// 步骤 1 找新品牌：候选从哪来、怎么判达标。纯函数，不联网（联网在 handlers 的 brand.discover）。
import { isDress, isRealProduct, normalizeShopify } from './brand-catalog.mjs';
import { EXTRA_POOL_ROWS } from './brand-pool.mjs';
//
// 候选三个来源：
//  1. 内置候选池：人工整理的美国市场品牌，7 个品类（连衣裙在下面 POOL_ROWS，其他品类在 brand-pool.mjs），
//     2026-12 在这边逐个打开官网核过一遍，打不开的、多品牌买手店已经剔掉；
//  2. 大模型推荐：文字模型按人群和门槛列品牌（模型记忆可能过时或编错官网，所以每个都要实测）；
//  3. 你粘贴的名单（品牌名 + 官网，一行一个）。
// 每个候选都实际打开官网核：连衣裙款数、官网正价中位数（美元）；网站热度用 Tranco 全球网站排名（越小越火）。
// “受青中年女性欢迎”里的年龄段没有公开数据能核，只能用候选池 / 大模型的判断，要人工确认。

/** [品牌, 官网, 人群 × 场合, 风格家族, 核心客群年龄下限, 上限, 一句话, 连衣裙类目页（服务器读不了、要浏览器核价的才填）] */
const POOL_ROWS = [
  ['Ulla Johnson', 'ullajohnson.com', 'boho × 日常约会', '精致浪漫女性化', 28, 50, '纽约设计师品牌，手工感印花、褶皱长裙'],
  ['Staud', 'staud.clothing', '年轻派对 × 日常约会', '精致浪漫女性化', 25, 40, '洛杉矶，造型感连衣裙，社媒热度高'],
  ['Cult Gaia', 'cultgaia.com', '度假 × 度假旅行', '修身性感晚装', 25, 40, '洛杉矶，镂空针织、度假晚装'],
  ['Mara Hoffman', 'marahoffman.com', '度假 × 度假旅行', '鲜艳印花度假', 28, 50, '纽约，可持续面料、度假长裙'],
  ['Christy Dawn', 'christydawn.com', 'boho × 日常约会', '缩褶棉质田园', 25, 45, '洛杉矶，碎花棉麻长裙、复古田园'],
  ['Agua Bendita', 'aguabendita.com', '度假 × 度假旅行', '鲜艳印花度假', 25, 45, '哥伦比亚手工刺绣度假裙，美国卖得多'],
  ['Veronica Beard', 'veronicabeard.com', '职场 × 通勤', '经典通勤学院', 30, 50, '纽约，通勤和场合连衣裙'],
  ['Tanya Taylor', 'tanyataylor.com', '浪漫甜美 × 派对节日', '鲜艳印花度假', 30, 50, '纽约，大胆印花，尺码到 3X'],
  ['Hunter Bell', 'hunterbellnyc.com', '浪漫甜美 × 派对节日', '浪漫甜美荷叶', 25, 45, '纽约，荷叶边、宾客裙'],
  ['Sea New York', 'sea-ny.com', '浪漫甜美 × 日常约会', '精致浪漫女性化', 25, 40, '纽约，蕾丝、刺绣、田园浪漫'],
  ['Cinq à Sept', 'cinqasept.nyc', '年轻派对 × 派对节日', '修身性感晚装', 28, 45, '纽约，派对和晚宴连衣裙'],
  ['Alice + Olivia', 'aliceandolivia.com', '年轻派对 × 派对节日', '修身性感晚装', 25, 45, '纽约，亮片、派对裙'],
  ['Saloni', 'saloni.com', '年轻派对 × 婚礼宾客', '精致浪漫女性化', 30, 50, '伦敦 / 纽约，婚礼宾客裙'],
  ['Bec + Bridge', 'becandbridge.com', '年轻派对 × 婚礼宾客', '修身性感晚装', 22, 38, '澳洲品牌，美国站美元价'],
  ['Sir the Label', 'sirthelabel.com', '度假 × 度假旅行', '精致浪漫女性化', 25, 40, '澳洲度假风，官网多半给澳元价'],
  ['Aje', 'ajeworld.com', '浪漫甜美 × 派对节日', '精致浪漫女性化', 25, 45, '澳洲，结构感浪漫连衣裙'],
  ['Réalisation Par', 'realisationpar.com', '年轻派对 × 日常约会', '修身性感晚装', 20, 35, '缎面印花吊带裙，年轻客群'],
  ['For Love & Lemons', 'forloveandlemons.com', '浪漫甜美 × 派对节日', '浪漫甜美荷叶', 20, 35, '洛杉矶，蕾丝、甜美派对裙', 'https://forloveandlemons.com/collections/dresses'],
  ['House of CB', 'houseofcb.com', '年轻派对 × 派对节日', '修身性感晚装', 20, 35, '伦敦，紧身束腰晚装，美国网红常穿'],
  ['Mille', 'shopmille.com', '浪漫甜美 × 日常约会', '缩褶棉质田园', 25, 40, '洛杉矶，缩褶泡泡袖棉裙'],
  ['Lirika Matoshi', 'lirikamatoshi.com', '浪漫甜美 × 派对节日', '浪漫甜美荷叶', 20, 35, '草莓裙出圈，薄纱甜美'],
  ['Sabina Musayev', 'sabinamusayev.com', '年轻派对 × 婚礼宾客', '修身性感晚装', 25, 40, '纽约，褶皱垂坠场合裙'],
  ['Lisa Says Gah', 'lisasaysgah.com', '年轻派对 × 日常约会', '精致浪漫女性化', 22, 35, '旧金山买手 + 自有款，复古俏皮'],
  ['Rouje', 'rouje.com', '浪漫甜美 × 日常约会', '精致浪漫女性化', 25, 40, '巴黎，法式碎花茶歇裙'],
  ['Madewell', 'madewell.com', '职场 × 通勤', '经典通勤学院', 25, 45, '美国大众休闲，连衣裙偏日常', 'https://www.madewell.com/womens/clothing/dresses'],
  ['Aritzia', 'aritzia.com', '职场 × 通勤', '经典通勤学院', 20, 35, '加拿大，美国年轻女性大热，站点有人机验证', 'https://www.aritzia.com/us/en/clothing/dresses'],
  ['Ganni', 'ganni.com', '年轻派对 × 日常约会', '精致浪漫女性化', 22, 38, '哥本哈根，印花、泡泡袖', 'https://www.ganni.com/us/dresses/'],
  ['Faherty', 'fahertybrand.com', '度假 × 度假旅行', '鲜艳印花度假', 30, 55, '美国海滨休闲'],
  ['Xirena', 'xirena.com', '度假 × 度假旅行', '鲜艳印花度假', 28, 50, '洛杉矶，度假衬衫裙'],
  ['Amanda Uprichard', 'amandauprichard.com', '年轻派对 × 婚礼宾客', '修身性感晚装', 22, 38, '纽约，约会和宾客裙'],
  ['Shoshanna', 'shoshanna.com', '年轻派对 × 婚礼宾客', '缎面宾客伴娘', 30, 50, '纽约，礼服和宾客裙'],
  ['Ramy Brook', 'ramybrook.com', '年轻派对 × 派对节日', '修身性感晚装', 30, 50, '纽约，派对、度假'],
  ['Simkhai', 'simkhai.com', '年轻派对 × 派对节日', '修身性感晚装', 25, 40, '洛杉矶，性感晚装'],
  ['Self-Portrait', 'self-portrait.com', '年轻派对 × 婚礼宾客', '精致浪漫女性化', 25, 40, '伦敦，蕾丝宾客裙，主站可能给英镑价'],
  ['Nicholas', 'nicholasthelabel.com', '年轻派对 × 婚礼宾客', '缎面宾客伴娘', 25, 40, '澳洲，缎面垂坠'],
  ['Lilly Pulitzer', 'lillypulitzer.com', '度假 × 度假旅行', '鲜艳印花度假', 25, 55, '美国东海岸度假印花，站点有人机验证', 'https://www.lillypulitzer.com/womens/dresses/'],
  ['Spell', 'spell.co', 'boho × 演唱会音乐节', '波西米亚飘逸', 22, 40, '澳洲波西米亚，官网多半给澳元价'],
  ['Auguste the Label', 'augustethelabel.com', 'boho × 日常约会', '波西米亚飘逸', 22, 38, '澳洲复古碎花'],
  ['Natalie Martin', 'nataliemartincollection.com', 'boho × 日常约会', '波西米亚飘逸', 28, 50, '洛杉矶，手绘印花飘逸长裙'],
  ['Brochu Walker', 'brochuwalker.com', '职场 × 通勤', '经典通勤学院', 30, 55, '洛杉矶，简约通勤'],
  ['Cleobella', 'cleobella.com', 'boho × 日常约会', '波西米亚飘逸', 25, 45, '洛杉矶，刺绣波西米亚'],
  ['Rails', 'railsclothing.com', '职场 × 通勤', '经典通勤学院', 25, 45, '洛杉矶，衬衫裙、休闲'],
  ['ba&sh', 'ba-sh.com', '年轻派对 × 日常约会', '精致浪漫女性化', 25, 40, '巴黎，美国门店多'],
  ['Diane von Furstenberg', 'dvf.com', '职场 × 通勤', '经典通勤学院', 28, 50, '裹身裙代表品牌'],
  ['Anine Bing', 'aninebing.com', '职场 × 通勤', '经典通勤学院', 25, 40, '洛杉矶，极简，连衣裙不多'],
  ['The Great', 'thegreat.com', '端庄妈妈 × 家庭照教会', '缩褶棉质田园', 28, 45, '加州，复古田园棉裙'],
  ['Mirror Palais', 'mirrorpalais.com', '年轻派对 × 派对节日', '修身性感晚装', 20, 32, '纽约，网红性感款，价格高'],
  ['Johnny Was', 'johnnywas.com', 'boho × 日常约会', '波西米亚飘逸', 35, 60, '洛杉矶刺绣波西米亚，客群偏成熟', 'https://www.johnnywas.com/collections/dresses'],
  ['A.L.C.', 'alcltd.com', '职场 × 通勤', '经典通勤学院', 28, 45, '纽约，利落通勤'],
  ['Sézane', 'sezane.com', '浪漫甜美 × 日常约会', '精致浪漫女性化', 25, 45, '巴黎，美国大热，站点有人机验证'],
  ['Banjanan', 'banjanan.com', '度假 × 度假旅行', '鲜艳印花度假', 30, 55, '纽约，印度手工印花'],
  ['Emerson Fry', 'emersonfry.com', '端庄妈妈 × 家庭照教会', '缩褶棉质田园', 30, 55, '纽约，棉麻宽松'],
  ['Rixo', 'rixo.co.uk', '浪漫甜美 × 日常约会', '精致浪漫女性化', 25, 40, '伦敦复古印花，有美元价'],
  ['Damson Madder', 'damsonmadder.com', '年轻派对 × 日常约会', '浪漫甜美荷叶', 20, 32, '伦敦，年轻俏皮'],
  ['Never Fully Dressed', 'neverfullydressed.com', '年轻派对 × 派对节日', '鲜艳印花度假', 22, 40, '伦敦，印花半身裙和连衣裙'],
  ['Ciao Lucia', 'ciaolucia.com', '浪漫甜美 × 日常约会', '精致浪漫女性化', 25, 40, '洛杉矶，意式复古'],
  ['Jenni Kayne', 'jennikayne.com', '职场 × 通勤', '经典通勤学院', 30, 50, '加州极简，连衣裙不多'],
  ['Sister Jane', 'sisterjane.com', '浪漫甜美 × 派对节日', '浪漫甜美荷叶', 20, 35, '伦敦，复古甜美'],
  ['Pink City Prints', 'pinkcityprints.com', '端庄妈妈 × 家庭照教会', '缩褶棉质田园', 28, 50, '印度木版印花棉裙'],
  ['Alémais', 'alemais.com', '度假 × 度假旅行', '鲜艳印花度假', 25, 45, '澳洲，艺术印花'],
  ['Boden', 'bodenusa.com', '端庄妈妈 × 家庭照教会', '鲜艳印花度假', 30, 55, '英国品牌美国站，印花连衣裙多'],
  ['Everlane', 'everlane.com', '职场 × 通勤', '经典通勤学院', 25, 45, '美国基础款，价格接近门槛'],
  ['Hope for Flowers', 'hopeforflowers.com', '浪漫甜美 × 日常约会', '精致浪漫女性化', 28, 45, 'Tracy Reese 的可持续线'],
];

const SECOND_LEVEL = /^(co|com|net|org|gov|ac)\.[a-z]{2}$/;
// 建站平台的共享域名：每家店是一个子域名，不能合并
const SHARED_HOSTS = new Set(['myshopify.com', 'wixsite.com', 'squarespace.com', 'bigcartel.com', 'square.site', 'shopifypreview.com']);
export const LEAD_POOL = [
  ...POOL_ROWS.map(([name, domain, audience, family, ageMin, ageMax, note, listUrl = '']) => ({ name, domain: `https://${domain}`, key: registrableDomain(domain), source: 'pool', category: 'dresses', audience, family, age: [ageMin, ageMax], note, listUrl })),
  ...EXTRA_POOL_ROWS.map(([name, domain, category, note, ageMin, ageMax]) => ({ name, domain: `https://${domain}`, key: registrableDomain(domain), source: 'pool', category, audience: '', family: '', age: ageMin ? [ageMin, ageMax] : null, note, listUrl: '' })),
];

/**
 * 品类：label 页面上的名字；threshold 中位价门槛默认值（连衣裙用品牌库的门槛）；keep 整店抽样时留哪些商品；unit 计数的说法。
 * 连衣裙读连衣裙类目；其他品类的品牌整店基本就是这个品类，整店抽样（前 1000 款）去掉不相干的再算中位价。
 */
const MENS_KIDS = /\b(men'?s|mens|man|boys?|kids?|baby|babies|toddlers?|infants?|youth)\b/i;
const PET_FOOD = /\b(food|foods|treats?|kibble|jerky|biscuits?|cookies?|supplements?|vitamins?|meals?|toppers?|broth|bully|chews|freeze[- ]dried|probiotics?|dental sticks?|catnip)\b/i;
// 门槛默认值按 2026-12 实测的中位价分布定（大约一半到三分之二的候选过线），页面上可以改。
// library：能不能加进品牌库（品牌库后面的打标、设计语言、矩阵目前只做女装）。
export const CATEGORIES = {
  dresses: { label: '女装·连衣裙', threshold: null, minCount: 15, unit: '连衣裙', library: true, keep: isDress,
    en: "dresses (women's)" },
  womens: { label: '女装·综合', threshold: 120, minCount: 10, unit: '款', library: true, keep: (p) => !MENS_KIDS.test(`${p.title} ${p.product_type || ''}`),
    en: "women's clothing (activewear, denim, knitwear, loungewear, intimates, plus size, everyday apparel)" },
  accessories: { label: '服饰配件', threshold: 80, minCount: 10, unit: '款', library: false, keep: () => true,
    en: "women's fashion accessories (jewelry, handbags, travel bags, hats, hair accessories, sunglasses, socks and hosiery)" },
  swim: { label: '泳装', threshold: 100, minCount: 10, unit: '款', library: true, keep: (p) => !MENS_KIDS.test(`${p.title} ${p.product_type || ''}`),
    en: "women's swimwear (bikinis, one-pieces, cover-ups)" },
  holiday: { label: '节日用品（非服装）', threshold: 30, minCount: 10, unit: '款', library: false, keep: () => true,
    en: 'non-apparel holiday and seasonal products (Christmas trees, ornaments, holiday and Halloween decor, party supplies, gift wrap)' },
  pet: { label: '宠物用品（非食品）', threshold: 30, minCount: 5, unit: '款', library: false, keep: (p) => !PET_FOOD.test(`${p.title} ${p.product_type || ''}`) || /\btoys?\b/i.test(p.title),
    en: 'non-food pet supplies (collars, leashes, harnesses, beds, toys, carriers, litter boxes, grooming, pet tech)' },
  cleaning: { label: '清洁用品', threshold: 20, minCount: 5, unit: '款', library: false, keep: () => true,
    en: 'household cleaning products and tools (cleaners, laundry, dish, mops, brushes, cloths)' },
};
/** 这个品类的门槛：连衣裙用品牌库的门槛，其他品类用设置里改过的或默认值。 */
export function thresholdFor(category, { threshold = 180, thresholds = {} } = {}) {
  if (!category || category === 'dresses') return threshold;
  const v = Number(thresholds?.[category]);
  return v > 0 ? v : categoryOf(category).threshold;
}
export const categoryOf = (key) => CATEGORIES[key] || CATEGORIES.dresses;

/** 整店抽样的原始商品 → 这个品类的商品（整理好的，带正价）。价格是 0 的（赠品、样品）不算。 */
export function categoryItems(category, products = [], { base = '', currency = 'USD' } = {}) {
  const cat = categoryOf(category);
  // 不到 $1 的是占位、赠品或样品（Byers' Choice 有一批 $0.01 的），不算
  return products.filter((p) => isRealProduct(p) && cat.keep(p)).map((p) => normalizeShopify(p, { base, currency })).filter((i) => i.regularPrice >= 1);
}

export const DEFAULT_DISCOVER = {
  ageMin: 25,
  ageMax: 45,
  count: 30,
  minDresses: 15,
  sources: ['pool', 'model'],
  browser: true,
  recheckDays: 14,
  category: 'dresses',
  thresholds: {},
  query: '',
  seedBrands: '',
  schedule: { enabled: false, intervalDays: 7, time: '10:00', lastRunAt: '' },
};

/** 候选的结论。 */
export const VERDICTS = {
  pass: '达标', low: '价低于门槛', few: '款数太少', check: '待核价', fx: '非美元价（按约数汇率估）', dead: '官网打不开', unchecked: '还没核',
};

/** 网址 / 域名 → { host, key, url }；key 用来去重、查网站排名（去掉 www. 和 us. 这类子站前缀）。 */
export function domainOf(input = '') {
  const raw = String(input || '').trim();
  if (!raw) return null;
  let u;
  try { u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`); } catch { return null; }
  const host = u.host.toLowerCase();
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host.replace(/:\d+$/, ''))) return null;
  const path = u.pathname.replace(/\/+$/, '');
  // 只保留像 /us 这样的国家子站前缀，其他路径（具体商品、类目）丢掉
  const prefix = /^\/(us|en-us|us-en|en)$/i.test(path) ? path.toLowerCase() : '';
  return { host, key: registrableDomain(host), url: `https://${host}${prefix}` };
}

/** www.shopdoen.com → shopdoen.com；us.ba-sh.com → ba-sh.com；rixo.co.uk → rixo.co.uk。 */
export function registrableDomain(host = '') {
  const parts = String(host).toLowerCase().replace(/:\d+$/, '').split('.').filter(Boolean);
  if (parts.length <= 2) return parts.join('.');
  const last2 = parts.slice(-2).join('.');
  return SECOND_LEVEL.test(last2) || SHARED_HOSTS.has(last2) ? parts.slice(-3).join('.') : last2;
}

const nameKey = (name = '') => String(name).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '');

/** 品牌库里已经有的（按域名和品牌名认）。 */
export function libraryIndex(brands = []) {
  const keys = new Set();
  const names = new Map();
  for (const b of brands) {
    const d = domainOf(b.url);
    if (d) keys.add(d.key);
    names.set(nameKey(b.name), b);
  }
  return { has: (lead) => keys.has(lead.key) || names.has(nameKey(lead.name)), byName: (name) => names.get(nameKey(name)) || null };
}

/**
 * 粘贴的名单 → 候选。一行一个，认这几种写法：
 *   Doen | shopdoen.com    Doen, https://www.shopdoen.com    shopdoen.com    Doen（只有名字的要大模型补官网）
 */
export function parseLeadText(text = '') {
  const out = [];
  for (const line of String(text).split(/\r?\n/)) {
    const s = line.replace(/^[\s\-*•\d.)]+/, '').trim();
    if (!s) continue;
    const parts = s.split(/\s*[|,，\t]\s*|\s+[-–—]\s+/).map((x) => x.trim()).filter(Boolean);
    const urlPart = parts.find((p) => /^https?:\/\//i.test(p) || /^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(p));
    const d = urlPart ? domainOf(urlPart) : null;
    const name = parts.filter((p) => p !== urlPart).join(' ').trim() || (d ? brandFromHost(d.key) : '');
    if (!name && !d) continue;
    out.push({ name, domain: d?.url || '', key: d?.key || '', source: 'paste' });
  }
  return out;
}
const brandFromHost = (key = '') => key.split('.')[0].replace(/^(shop|the|wear|us)(?=[a-z]{4,})/, '').replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

/** 约数汇率（只用来粗筛：非美元站的中位价折成美元比门槛）。 */
export const FX_TO_USD = { USD: 1, AUD: 0.65, CAD: 0.72, NZD: 0.59, GBP: 1.27, EUR: 1.08, CHF: 1.13, DKK: 0.145, SEK: 0.095, JPY: 0.0066, CNY: 0.14, HKD: 0.128, SGD: 0.74 };
export function toUsd(amount, currency = 'USD') {
  if (amount == null || !Number.isFinite(Number(amount))) return null;
  const rate = FX_TO_USD[String(currency || 'USD').toUpperCase()];
  if (!rate) return null;
  return Math.round(Number(amount) * rate);
}

/** 核心客群年龄和目标人群对不对得上：fit / young（偏年轻）/ mature（偏成熟）/ ''（不知道）。 */
export function ageFit(age, { ageMin = DEFAULT_DISCOVER.ageMin, ageMax = DEFAULT_DISCOVER.ageMax } = {}) {
  if (!Array.isArray(age) || age.length < 2 || !Number(age[0]) || !Number(age[1])) return '';
  const [a, b] = [Number(age[0]), Number(age[1])];
  const overlap = Math.max(0, Math.min(b, ageMax) - Math.max(a, ageMin));
  if (overlap >= Math.max(1, b - a) * 0.6) return 'fit';
  return (a + b) / 2 < (ageMin + ageMax) / 2 ? 'young' : 'mature';
}

/**
 * 判一个候选（看实测的 info）：
 *  - dead：官网打不开；check：服务器读不了价（被拦 / 不是 Shopify / 没认出连衣裙类目），要浏览器核；
 *  - few：这个品类的商品少于 minCount 款（连衣裙 15 款：不是连衣裙品牌）；
 *  - 中位价（美元，非美元按约数汇率折）≥ 门槛 → pass，否则 low；非美元的 pass 标成 fx 提醒。
 */
export function judgeLead(info = {}, { threshold = 180, minDresses = DEFAULT_DISCOVER.minDresses, minCount } = {}) {
  if (!info.checkedAt) return { verdict: 'unchecked', medianUsd: null };
  if (info.dead) return { verdict: 'dead', medianUsd: null };
  const count = info.count ?? info.dresses ?? 0;
  const min = minCount ?? (!info.category || info.category === 'dresses' ? minDresses : categoryOf(info.category).minCount);
  if (info.median == null || !count) return { verdict: 'check', medianUsd: null };
  const medianUsd = (info.currency || 'USD') === 'USD' ? info.median : toUsd(info.median, info.currency);
  if (medianUsd == null) return { verdict: 'check', medianUsd: null };
  if (count < min && !info.sampled) return { verdict: 'few', medianUsd };
  if (medianUsd < threshold) return { verdict: 'low', medianUsd };
  return { verdict: (info.currency || 'USD') === 'USD' ? 'pass' : 'fx', medianUsd };
}

const VERDICT_ORDER = { pass: 0, fx: 1, check: 2, low: 3, few: 4, unchecked: 5, dead: 6 };
/** 排序：达标的在前；同一档里网站越火越靠前，没有排名的按中位价。 */
export function sortLeads(leads = []) {
  return [...leads].sort((a, b) => (VERDICT_ORDER[a.verdict] ?? 9) - (VERDICT_ORDER[b.verdict] ?? 9)
    || (a.info?.rank || 9e9) - (b.info?.rank || 9e9)
    || (b.medianUsd || 0) - (a.medianUsd || 0)
    || String(a.name).localeCompare(String(b.name)));
}

/** 网站热度的说法（Tranco 全球网站排名）。 */
export function rankLabel(rank) {
  if (!rank) return '';
  if (rank <= 30_000) return '很火';
  if (rank <= 150_000) return '火';
  if (rank <= 500_000) return '中等';
  if (rank <= 1_500_000) return '小众';
  return '很小众';
}

// ---------------------------------------------------------------- 大模型推荐
export const AUDIENCE_CELLS = ['boho × 演唱会音乐节', 'boho × 日常约会', '端庄妈妈 × 家庭照教会', 'midsize × 派对节日', '年轻派对 × 婚礼宾客', '年轻派对 × 派对节日', '年轻派对 × 日常约会', '度假新娘 × 婚礼宾客', '职场 × 通勤', '度假 × 度假旅行', '浪漫甜美 × 派对节日', '浪漫甜美 × 日常约会'];

/** 让文字模型推荐品牌的提示词。exclude：品牌库和候选里已有的名字（别重复推荐）；names：只有名字、要补官网的。 */
export function leadPrompt({ ageMin = 25, ageMax = 45, threshold = 180, count = 30, exclude = [], names = [], category = 'dresses' } = {}) {
  const dress = !category || category === 'dresses';
  const what = categoryOf(category).en;
  const system = `You are a US consumer-brand market analyst${dress ? ' for womenswear' : ''}. Answer with JSON only.`;
  const ask = count > 0 ? (dress
    ? `List ${count} women's fashion brands that sell dresses through their own official website to US customers, whose core customers are US women aged ${ageMin}-${ageMax}, and whose dresses' regular (full) price median is about $${threshold} or more. Prefer brands with a large dress assortment and real popularity in the US (social media, celebrities, department stores).`
    : `List ${count} brands that sell ${what} through their own official website to US customers, popular with US women aged ${ageMin}-${ageMax} (as wearers or as the household shoppers), and whose products' regular (full) price median is about $${threshold} or more. Prefer brands with real popularity in the US (social media, TikTok, department stores, Target / Costco presence is fine but they must have their own online store).`)
    + ` Do not list multi-brand retailers or marketplaces (Revolve, Nordstrom, Shopbop, Chewy, Amazon...). Do not list these brands: ${exclude.slice(0, 200).join(', ') || '(none)'}.` : '';
  const fill = names.length ? `${ask ? '\nAlso include these brands (fill in their official US website): ' : 'For each of these brands give its official US website: '}${names.join(', ')}.` : '';
  const user = `${ask}${fill}
For each brand return: name; domain (official website host, US storefront if separate, e.g. "www.example.com" or "us.example.com"); ${dress ? 'dressUrl (full URL of the dresses category page if you know it, else ""); ' : ''}ageMin and ageMax (core customer age); ${dress ? `audience (pick one: ${AUDIENCE_CELLS.join(' / ')}); family (one of: 波西米亚飘逸 / 缩褶棉质田园 / 浪漫甜美荷叶 / 缎面宾客伴娘 / 修身性感晚装 / 经典通勤学院 / 鲜艳印花度假 / 精致浪漫女性化); ` : ''}priceGuess (your estimate of the ${dress ? 'dress' : 'product'} median regular price in USD, a number); reason (one short sentence in Simplified Chinese: ${dress ? 'who wears it' : 'what it sells and who buys it'} and why it fits).
Return {"brands":[{...}]}. If unsure about a domain, still give your best guess; it will be verified by opening the site.`;
  return [{ role: 'system', content: system }, { role: 'user', content: user }];
}

/** 模型回复 → 候选（去掉没名字或官网不像域名的）。 */
export function parseModelLeads(json, { category = 'dresses' } = {}) {
  const list = Array.isArray(json) ? json : Array.isArray(json?.brands) ? json.brands : [];
  const out = [];
  for (const x of list) {
    if (!x || typeof x !== 'object') continue;
    const name = String(x.name || '').trim().slice(0, 80);
    const d = domainOf(x.domain || x.website || x.url || '');
    if (!name || !d) continue;
    const ageMin = Number(x.ageMin) || null;
    const ageMax = Number(x.ageMax) || null;
    let listUrl = '';
    try { const u = new URL(String(x.dressUrl || '')); if (registrableDomain(u.host) === d.key) listUrl = u.href; } catch { listUrl = ''; }
    out.push({
      name, domain: d.url, key: d.key, source: 'model', category, listUrl,
      age: ageMin && ageMax ? [ageMin, ageMax] : null,
      audience: AUDIENCE_CELLS.includes(x.audience) ? x.audience : '',
      family: String(x.family || '').trim().slice(0, 20),
      priceGuess: Number(x.priceGuess) || null,
      note: String(x.reason || '').trim().slice(0, 120),
    });
  }
  return out;
}
