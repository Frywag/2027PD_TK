// 演示用的合成数据：品牌、品牌商品、TK 商品（官方导出表）、详情页采集结果、评论、竞品、大模型回复。
// 全部是编的：品牌名、店铺名、商品 ID、标题、销量都不对应任何真实商家。确定性（固定种子），每次录制一样。
import { rangeDays, rangeLabel } from '../../src/providers/echotik-detail.mjs';

// ---------- 小工具 ----------
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const hashStr = (s) => { let h = 2166136261; for (const c of String(s)) { h ^= c.codePointAt(0); h = Math.imul(h, 16777619); } return h >>> 0; };
const round2 = (n) => Math.round(n * 100) / 100;
export const cover = (id) => `https://demo.invalid/cover/${id}.svg`;
/** 页面上「销量增长」的显示：≥1 万用「万」，两位小数；否则千分位。 */
export function salesDisplay(n) {
  if (n >= 1e8) return `${+(n / 1e8).toFixed(2)}亿`;
  if (n >= 1e4) return `${+(n / 1e4).toFixed(2)}万`;
  return n.toLocaleString('en-US');
}

export const DETAIL_RANGE = { start: '2026-03-01', end: '2026-08-30' };
export const EXPORT_DATE = '2026-11-30';

// ---------- 用户、项目 ----------
export const USER = { username: 'demo', password: 'demo-pass-2026', displayName: '演示账号' };
export const PROJECT = { name: '演示 · 一片式泳衣跟款', category: '一片式泳衣' };

// ---------- 品牌 ----------
export const BRANDS = [
  { code: 'BR-D1', slug: 'corallo', name: 'Corallo Studio', url: 'https://www.corallostudio.example', medianPrice: 245, audience: '度假 × 度假旅行', language: 'imported', tagInSeed: true },
  { code: 'BR-D2', slug: 'tidewell', name: 'Tidewell', url: 'https://www.tidewell.example', medianPrice: 228, audience: '浪漫甜美 × 海滩泳池', language: 'imported', tagInSeed: true },
  { code: 'BR-D3', slug: 'saltglass', name: 'Saltglass', url: 'https://www.saltglass.example', medianPrice: 178, audience: '极简 × 海滩泳池', language: 'imported', tagInSeed: false },
  { code: 'BR-D4', slug: 'lunawave', name: 'Lunawave', url: 'https://www.lunawave.example', medianPrice: 172, audience: '年轻派对 × 泳池派对', language: 'imported', tagInSeed: true },
  { code: 'BR-D5', slug: 'bluefin', name: 'Bluefin Atelier', url: 'https://www.bluefinatelier.example', medianPrice: 165, audience: '经典 × 度假旅行', language: 'imported', tagInSeed: true },
  { code: 'BR-D6', slug: 'marisol', name: 'Marisol Lane', url: 'https://www.marisollane.example', medianPrice: 138, audience: 'midsize × 家庭度假', language: 'imported', tagInSeed: false },
];
/** 第 1 步「打标」演示用的品牌（种子数据里没打过标）。 */
export const BRAND_TO_TAG = 'Saltglass';

// 视觉打标的款式族（只用 tagging.mjs 词表里的值）
const FAM = {
  ruffleFloral: { motif: '大花卉', texture: '哑光平纹', collar: '方领', sleeve_length: '无袖', sleeve_shape: '飞飞袖', dress_shape: '收腰扩摆', length: '及臀', color_saturation: '高饱和', color_value: '中', rulers: ['柔', '繁', '经典'], fit: '合身', skin: '中', decorations: ['ruffle'], sp3: true },
  crochet: { motif: '纯色', texture: '镂空花型', collar: 'V领', sleeve_length: '无袖', sleeve_shape: '无', dress_shape: '直落不扩', length: '及臀', color_saturation: '低饱和', color_value: '浅', rulers: ['柔', '繁', '经典'], fit: '合身', skin: '高', decorations: ['lace', 'cutout'], sp3: true },
  ditsySkirt: { motif: '小碎花', texture: '哑光平纹', collar: '心形领', sleeve_length: '无袖', sleeve_shape: '飞飞袖', dress_shape: '收腰扩摆', length: '大腿中', color_saturation: '中饱和', color_value: '中', rulers: ['柔', '繁', '潮流'], fit: '合身', skin: '低', decorations: ['tiered', 'ruffle'], sp3: true },
  puffGingham: { motif: '格纹', texture: '哑光平纹', collar: '方领', sleeve_length: '短袖', sleeve_shape: '蓬起袖', dress_shape: '收腰扩摆', length: '及臀', color_saturation: '中饱和', color_value: '浅', rulers: ['柔', '繁', '潮流'], fit: '合身', skin: '低', decorations: ['puff', 'smocking'], sp3: true },
  dotHalter: { motif: '波点', texture: '哑光平纹', collar: '挂脖', sleeve_length: '无袖', sleeve_shape: '无', dress_shape: '直落不扩', length: '及臀', color_saturation: '低饱和', color_value: '深', rulers: ['柔', '简', '经典'], fit: '合身', skin: '中', decorations: ['bow'], sp3: true },
  ribbed: { motif: '纯色', texture: '针织弹力', collar: '方领', sleeve_length: '无袖', sleeve_shape: '无', dress_shape: '直落不扩', length: '及臀', color_saturation: '低饱和', color_value: '深', rulers: ['直', '简', '经典'], fit: '合身', skin: '中', decorations: [], sp3: true },
  stripe: { motif: '条纹', texture: '针织弹力', collar: '一字领', sleeve_length: '无袖', sleeve_shape: '无', dress_shape: '直落不扩', length: '及臀', color_saturation: '中饱和', color_value: '深', rulers: ['直', '简', '经典'], fit: '合身', skin: '中', decorations: [], sp3: true },
  sculpt: { motif: '纯色', texture: '光泽垂坠', collar: 'V领', sleeve_length: '无袖', sleeve_shape: '无', dress_shape: '贴身包住', length: '及臀', color_saturation: '低饱和', color_value: '深', rulers: ['柔', '简', '潮流'], fit: '贴身', skin: '高', decorations: ['ruching'], sp3: true },
  shimmer: { motif: '纯色', texture: '亮片闪光', collar: '抹胸', sleeve_length: '无袖', sleeve_shape: '无', dress_shape: '直落不扩', length: '及臀', color_saturation: '中饱和', color_value: '中', rulers: ['直', '繁', '潮流'], fit: '合身', skin: '高', decorations: ['cutout'], sp3: true },
  animal: { motif: '动物纹', texture: '光泽垂坠', collar: 'V领', sleeve_length: '无袖', sleeve_shape: '无', dress_shape: '直落不扩', length: '及臀', color_saturation: '中饱和', color_value: '中', rulers: ['直', '繁', '潮流'], fit: '合身', skin: '高', decorations: [], sp3: true },
  tieDye: { motif: '扎染', texture: '针织弹力', collar: '一字领', sleeve_length: '无袖', sleeve_shape: '无', dress_shape: '直落不扩', length: '及臀', color_saturation: '高饱和', color_value: '中', rulers: ['直', '繁', '潮流'], fit: '合身', skin: '高', decorations: ['cutout'], sp3: true },
  mesh: { motif: '纯色', texture: '轻薄透视', collar: '高领', sleeve_length: '长袖', sleeve_shape: '合身', dress_shape: '直落不扩', length: '及臀', color_saturation: '低饱和', color_value: '深', rulers: ['直', '简', '潮流'], fit: '合身', skin: '低', decorations: ['buttons'], sp3: true },
  plusRuched: { motif: '大花卉', texture: '哑光平纹', collar: 'V领', sleeve_length: '无袖', sleeve_shape: '无', dress_shape: '收腰扩摆', length: '及臀', color_saturation: '中饱和', color_value: '中', rulers: ['柔', '繁', '经典'], fit: '合身', skin: '中', body: '大码', decorations: ['ruching'], sp3: true },
  print: { motif: '几何', texture: '哑光平纹', collar: '高领', sleeve_length: '无袖', sleeve_shape: '无', dress_shape: '直落不扩', length: '及臀', color_saturation: '中饱和', color_value: '中', rulers: ['直', '繁', '经典'], fit: '合身', skin: '低', decorations: [], sp3: true },
};

// ---------- 品牌官网商品（P5 采集结果的格式） ----------
const BP = {
  'Corallo Studio': [
    ['Amalfi Ruffle-Trim Square-Neck One-Piece', 265, 'ruffleFloral', '红'], ['Positano Crochet Plunge Maillot', 285, 'crochet', '白'], ['Sorrento Floral Flutter One-Piece', 245, 'ruffleFloral', '橙'],
    ['Capri Hand-Painted Halter One-Piece', 298, 'ruffleFloral', '多色', { collar: '挂脖', sleeve_shape: '无', motif: '手绘晕染' }], ['Ravello Lace-Inset Sweetheart Suit', 320, 'crochet', '米杏', { collar: '心形领' }],
    ['Procida Floral Skirted One-Piece', 235, 'ruffleFloral', '黄', { length: '大腿中' }], ['Lipari Ruffle Off-Shoulder One-Piece', 255, 'ruffleFloral', '红', { collar: '一字领' }],
    ['Ischia Crochet-Trim Square-Neck Suit', 240, 'crochet', '白', { collar: '方领' }], ['Cetara Paisley Tie-Back One-Piece', 215, 'ruffleFloral', '蓝', { motif: '佩斯利', sleeve_shape: '无' }],
    ['Praiano Ditsy Floral Ruffle Suit', 225, 'ditsySkirt', '粉', { length: '及臀' }], ['Atrani Lace-Up Floral One-Piece', 248, 'ruffleFloral', '橙', { collar: 'V领' }],
    ['Maiori Floral Puff-Strap Maillot', 230, 'ruffleFloral', '红', { sleeve_shape: '蓬起袖' }], ['Vietri Crochet Halter One-Piece', 270, 'crochet', '米杏', { collar: '挂脖' }],
    ['Furore Tropical Bloom One-Piece', 195, 'ruffleFloral', '绿', { sleeve_shape: '无', dress_shape: '直落不扩' }],
  ],
  Tidewell: [
    ['Marina Smocked Gingham One-Piece', 228, 'puffGingham', '粉'], ['Clover Tiered Skirt Swim Dress', 245, 'ditsySkirt', '蓝'], ['Daisy Ditsy Ruffle-Strap One-Piece', 218, 'ditsySkirt', '黄', { length: '及臀' }],
    ['Sunday Puff-Sleeve Swimsuit', 238, 'puffGingham', '白', { motif: '小碎花' }], ['Seabreeze Eyelet Ruffle One-Piece', 252, 'ruffleFloral', '白', { texture: '镂空花型', motif: '纯色' }],
    ['Picnic Dot Bow-Front One-Piece', 210, 'dotHalter', '红', { collar: '方领', rulers: ['柔', '繁', '潮流'] }], ['Lemonade Gingham Tie-Shoulder Suit', 205, 'puffGingham', '黄', { sleeve_length: '无袖', sleeve_shape: '飞飞袖' }],
    ['Peony Ditsy Sweetheart Swim Dress', 260, 'ditsySkirt', '粉'], ['Harbor Dot Ruffle-Hem One-Piece', 222, 'dotHalter', '蓝', { dress_shape: '收腰扩摆', decorations: ['ruffle'], rulers: ['柔', '繁', '潮流'] }],
    ['Cottage Shirred Puff-Sleeve Suit', 248, 'puffGingham', '粉', { motif: '小碎花' }], ['Twirl Tiered Ditsy One-Piece', 236, 'ditsySkirt', '蓝'],
    ['Bonnet Gingham Square-Neck Suit', 214, 'puffGingham', '蓝'], ['Petal Flutter-Sleeve Ditsy Swimsuit', 228, 'ditsySkirt', '粉', { length: '及臀' }],
    ['Breezy Ruffle Floral One-Piece', 240, 'ruffleFloral', '粉', { color_saturation: '中饱和', color_value: '浅' }],
  ],
  Saltglass: [
    ['Ridge Ribbed Square-Neck Maillot', 198, 'ribbed', '黑'], ['Atlas Ribbed Halter One-Piece', 205, 'ribbed', '米杏', { collar: '挂脖', color_value: '浅' }], ['Dune Scoop-Back Tank Suit', 176, 'ribbed', '棕卡其', { collar: 'U领', color_value: '中' }],
    ['Meridian Stripe Bardot One-Piece', 210, 'stripe', '蓝'], ['Basalt High-Neck Maillot', 220, 'ribbed', '黑', { collar: '高领' }], ['Cove Color-Block One-Piece', 188, 'ribbed', '多色', { motif: '拼接撞色', color_saturation: '中饱和', color_value: '中' }],
    ['Moss Ribbed Square-Neck Suit', 196, 'ribbed', '绿'], ['Shoreline Stripe Long-Sleeve Suit', 235, 'stripe', '白', { sleeve_length: '长袖', sleeve_shape: '合身', collar: '高领', color_value: '浅' }],
    ['Flint Scoop One-Piece', 168, 'ribbed', '灰', { collar: 'U领' }], ['Pebble Belted Maillot', 214, 'ribbed', '米杏', { decorations: ['belt'], color_value: '浅' }],
    ['Kelp Halter Ribbed One-Piece', 199, 'ribbed', '绿', { collar: '挂脖' }], ['Breakwater Stripe Square-Neck Suit', 186, 'stripe', '黑', { collar: '方领' }],
    ['Slate Zip-Front Maillot', 225, 'mesh', '灰', { texture: '针织弹力', sleeve_length: '无袖', sleeve_shape: '无' }], ['Sandbar Twist One-Piece', 178, 'ribbed', '米杏', { color_value: '浅' }],
  ],
  Lunawave: [
    ['Nova Shimmer Bandeau One-Piece', 168, 'shimmer', '金属'], ['Eclipse Cutout High-Leg Suit', 182, 'sculpt', '黑', { dress_shape: '直落不扩', fit: '合身' }], ['Solstice Metallic Plunge One-Piece', 176, 'shimmer', '金属', { collar: 'V领' }],
    ['Aurora Glitter Halter Suit', 158, 'shimmer', '紫', { collar: '挂脖' }], ['Comet Animal-Print One-Piece', 164, 'animal', '棕卡其'], ['Neon Tie-Dye Cutout Suit', 149, 'tieDye', '多色'],
    ['Starlight Sequin One-Shoulder Suit', 195, 'shimmer', '金属', { collar: '一字领' }], ['Lunar Ribbed Cutout One-Piece', 172, 'ribbed', '紫', { color_saturation: '高饱和', color_value: '中' }],
    ['Orbit Zebra High-Cut Suit', 166, 'animal', '黑'], ['Galaxy Shine Square-Neck Suit', 188, 'shimmer', '金属', { collar: '方领' }],
    ['Pulse Leopard Halter One-Piece', 158, 'animal', '棕卡其', { collar: '挂脖' }], ['Vega Sparkle Strapless Suit', 178, 'shimmer', '金属'],
  ],
  'Bluefin Atelier': [
    ['Harbor Stripe Boatneck One-Piece', 168, 'stripe', '蓝'], ['Mariner Halter Maillot', 172, 'dotHalter', '蓝', { motif: '纯色' }], ['Keel Zip-Front Long-Sleeve Suit', 189, 'mesh', '蓝', { texture: '哑光平纹' }],
    ['Regatta Stripe Square-Neck Suit', 158, 'stripe', '红', { collar: '方领', texture: '哑光平纹' }], ['Anchor Dot Halter One-Piece', 162, 'dotHalter', '蓝'], ['Sailor Button-Front Maillot', 176, 'stripe', '白', { motif: '纯色', collar: 'V领', decorations: ['buttons'] }],
    ['Bowline Stripe Bardot Suit', 165, 'stripe', '蓝', { texture: '哑光平纹' }], ['Starboard Belted One-Piece', 159, 'ribbed', '蓝', { texture: '哑光平纹', decorations: ['belt'] }],
    ['Lighthouse Stripe Halter Suit', 168, 'stripe', '红', { collar: '挂脖', texture: '哑光平纹' }], ['Coastal Pinstripe Maillot', 154, 'stripe', '白', { texture: '哑光平纹', collar: 'V领' }],
    ['Deckhand Square-Neck Swimsuit', 149, 'ribbed', '白', { texture: '哑光平纹', color_value: '浅' }], ['Yacht Club Stripe One-Piece', 185, 'stripe', '蓝', { texture: '哑光平纹' }],
  ],
  'Marisol Lane': [
    ['Bella Ruched Tummy-Control One-Piece', 138, 'plusRuched', '黑', { motif: '纯色' }], ['Coastline Floral Skirted Suit', 142, 'plusRuched', '蓝'], ['Sienna Wrap-Front One-Piece', 129, 'plusRuched', '红', { motif: '纯色' }],
    ['Palma Floral Underwire Suit', 148, 'plusRuched', '多色'], ['Lucia Tummy-Control Swim Dress', 136, 'ditsySkirt', '黑', { body: '大码' }], ['Rosa Ruched Halter One-Piece', 132, 'plusRuched', '粉', { collar: '挂脖' }],
    ['Isla Floral V-Neck Suit', 125, 'plusRuched', '绿'], ['Carmen Shirred Side One-Piece', 139, 'plusRuched', '黑', { motif: '纯色' }],
    ['Vida Skirted Floral Swimsuit', 144, 'ditsySkirt', '蓝', { body: '大码', motif: '大花卉' }], ['Luz Ruched Square-Neck Suit', 134, 'plusRuched', '橙', { collar: '方领' }],
  ],
};

function vision(spec, colorFamily) {
  const s = { ...spec };
  const axes = {
    garment_type: { value: '其他', conf: 0.92 },
    length: { value: s.length, conf: 0.86 },
    dress_shape: { value: s.dress_shape, conf: 0.84 },
    texture: { value: s.texture, conf: 0.82 },
    motif: { value: s.motif, conf: 0.9 },
    color_family: { value: s.color_family || colorFamily, conf: 0.88 },
    color_saturation: { value: s.color_saturation, conf: 0.74 },
    color_value: { value: s.color_value, conf: 0.72 },
    collar: { value: s.collar, conf: 0.87 },
    sleeve_length: { value: s.sleeve_length, conf: 0.93 },
    sleeve_shape: { value: s.sleeve_shape, conf: 0.8 },
  };
  return {
    axes,
    rulers: { line: s.rulers[0], decoration: s.rulers[1], era: s.rulers[2] },
    fit: s.fit, skin: s.skin, season: '春夏', body: s.body || '标准',
    decorations: s.decorations || [], selling_point_3s: s.sp3 !== false,
  };
}

export const BRAND_PRODUCTS = [];
for (const b of BRANDS) {
  (BP[b.name] || []).slice(0, 10).forEach(([title, price, fam, color, over = {}], i) => {
    const code = `${b.code.replace('BR-', '')}-${String(i + 1).padStart(3, '0')}`;
    const spec = { ...FAM[fam], ...over };
    BRAND_PRODUCTS.push({
      brand: b.name, brandCode: b.code, code, title, price, color, image: cover(code),
      vision: vision(spec, color),
    });
  });
}

/** P5 采集结果格式的 CSV 行（品牌导入用）。 */
export function brandProductRows() {
  const headers = ['brand_id', 'brand', 'style_code', '商品名', '现价', '主图URL'];
  const rows = BRAND_PRODUCTS.map((p) => [p.brandCode, p.brand, p.code, p.title, String(p.price), p.image]);
  return { headers, rows };
}

// ---------- 导入的打分画像（BuddyLove匹配结果.csv 的列） ----------
const IMPORTED_LANG = {
  'Corallo Studio': {
    words: 'floral|crochet|lace',
    motif: { 大花卉: 1, 小碎花: 0.9, 手绘晕染: 0.88, 佩斯利: 0.8, 拼接撞色: 0.7, 波点: 0.6, 扎染: 0.55, 条纹: 0.55, 纯色: 0.5, 格纹: 0.5, 几何: 0.45, 动物纹: 0.3 },
    texture: { 镂空花型: 1, 哑光平纹: 0.9, 光泽垂坠: 0.68, 针织弹力: 0.6, 轻薄透视: 0.5, 亮片闪光: 0.35 },
    sleeve: { '无袖|飞飞袖': 1, '短袖|飞飞袖': 0.95, '无袖|无': 0.85, '无袖|蓬起袖': 0.82, '短袖|蓬起袖': 0.78, '长袖|合身': 0.3 },
    dress_shape: { 收腰扩摆: 1, 直落不扩: 0.75, 贴身包住: 0.4 },
    color: { '红|高饱和|中': 1, '橙|高饱和|中': 0.95, '多色|高饱和|中': 0.95, '黄|高饱和|中': 0.86, '白|低饱和|浅': 0.92, '米杏|低饱和|浅': 0.84, '粉|中饱和|浅': 0.8, '蓝|中饱和|中': 0.78, '绿|中饱和|中': 0.74, '棕卡其|中饱和|中': 0.5, '黑|低饱和|深': 0.45, '金属|中饱和|中': 0.3 },
    length: { 及臀: 1, 大腿中: 0.88, 露腰: 0.4 },
    collar: { 方领: 1, 心形领: 0.9, 一字领: 0.9, V领: 0.85, 挂脖: 0.76, 细吊带: 0.75, U领: 0.7, 抹胸: 0.6, 高领: 0.4 },
  },
  Tidewell: {
    words: 'ruffle|smocked|tiered|puff|eyelet',
    motif: { 小碎花: 1, 格纹: 0.96, 波点: 0.9, 大花卉: 0.8, 手绘晕染: 0.62, 纯色: 0.6, 条纹: 0.55, 佩斯利: 0.5, 拼接撞色: 0.4, 几何: 0.35, 扎染: 0.3, 动物纹: 0.2 },
    texture: { 镂空花型: 0.96, 哑光平纹: 0.94, 针织弹力: 0.55, 光泽垂坠: 0.5, 轻薄透视: 0.45, 亮片闪光: 0.2 },
    sleeve: { '无袖|飞飞袖': 1, '短袖|蓬起袖': 0.98, '短袖|飞飞袖': 0.9, '无袖|无': 0.7, '无袖|蓬起袖': 0.88, '长袖|合身': 0.3 },
    dress_shape: { 收腰扩摆: 1, 直落不扩: 0.65, 贴身包住: 0.3 },
    color: { '粉|中饱和|浅': 1, '蓝|中饱和|中': 0.95, '黄|中饱和|浅': 0.92, '白|低饱和|浅': 0.9, '粉|中饱和|中': 0.9, '红|高饱和|中': 0.75, '绿|中饱和|中': 0.7, '多色|高饱和|中': 0.65, '黑|低饱和|深': 0.5 },
    length: { 及臀: 1, 大腿中: 0.95, 露腰: 0.3 },
    collar: { 方领: 1, 心形领: 0.95, 一字领: 0.85, 细吊带: 0.8, 挂脖: 0.7, V领: 0.65, U领: 0.6, 高领: 0.3 },
  },
  'Bluefin Atelier': {
    words: 'stripe|nautical|bow',
    motif: { 条纹: 1, 纯色: 0.9, 波点: 0.85, 格纹: 0.6, 几何: 0.55, 大花卉: 0.35 },
    texture: { 哑光平纹: 1, 针织弹力: 0.8, 光泽垂坠: 0.6, 镂空花型: 0.4 },
    sleeve: { '无袖|无': 1, '长袖|合身': 0.9, '无袖|飞飞袖': 0.45 },
    dress_shape: { 直落不扩: 1, 收腰扩摆: 0.6, 贴身包住: 0.55 },
    color: { '蓝|中饱和|深': 1, '白|低饱和|浅': 0.95, '红|中饱和|深': 0.9, '黑|低饱和|深': 0.7 },
    length: { 及臀: 1 },
    collar: { 一字领: 1, 挂脖: 0.95, 方领: 0.9, V领: 0.85, 高领: 0.8 },
  },
  Saltglass: {
    words: 'ribbed|minimal|stripe',
    motif: { 纯色: 1, 条纹: 0.96, 拼接撞色: 0.86, 几何: 0.7, 动物纹: 0.45, 波点: 0.45, 大花卉: 0.35, 小碎花: 0.3, 格纹: 0.35, 扎染: 0.3 },
    texture: { 针织弹力: 1, 哑光平纹: 0.92, 光泽垂坠: 0.74, 轻薄透视: 0.55, 镂空花型: 0.4, 亮片闪光: 0.3 },
    sleeve: { '无袖|无': 1, '长袖|合身': 0.82, '无袖|飞飞袖': 0.4, '短袖|蓬起袖': 0.3 },
    dress_shape: { 直落不扩: 1, 贴身包住: 0.85, 收腰扩摆: 0.45 },
    color: { '黑|低饱和|深': 1, '米杏|低饱和|浅': 0.96, '绿|低饱和|深': 0.92, '棕卡其|低饱和|中': 0.9, '白|低饱和|浅': 0.88, '蓝|中饱和|深': 0.86, '灰|低饱和|深': 0.9, '多色|中饱和|中': 0.7, '红|高饱和|中': 0.4, '粉|中饱和|浅': 0.4 },
    length: { 及臀: 1, 露腰: 0.6, 大腿中: 0.5 },
    collar: { 方领: 1, U领: 0.95, 挂脖: 0.92, 高领: 0.88, 一字领: 0.8, V领: 0.72, 心形领: 0.45 },
  },
  Lunawave: {
    words: 'sparkle|glitter|sequin',
    motif: { 纯色: 1, 动物纹: 0.9, 扎染: 0.85, 拼接撞色: 0.7, 大花卉: 0.4 },
    texture: { 亮片闪光: 1, 光泽垂坠: 0.9, 针织弹力: 0.6, 哑光平纹: 0.5 },
    sleeve: { '无袖|无': 1, '无袖|飞飞袖': 0.4 },
    dress_shape: { 直落不扩: 1, 贴身包住: 0.95, 收腰扩摆: 0.35 },
    color: { '金属|中饱和|中': 1, '黑|低饱和|深': 0.9, '紫|中饱和|中': 0.85, '棕卡其|中饱和|中': 0.8, '多色|高饱和|中': 0.75 },
    length: { 及臀: 1 },
    collar: { 抹胸: 1, 挂脖: 0.9, V领: 0.88, 一字领: 0.85, 方领: 0.6 },
  },
  'Marisol Lane': {
    words: 'floral|ruched',
    motif: { 大花卉: 1, 纯色: 0.92, 小碎花: 0.8, 波点: 0.6, 条纹: 0.5 },
    texture: { 哑光平纹: 1, 针织弹力: 0.7, 光泽垂坠: 0.65, 镂空花型: 0.5 },
    sleeve: { '无袖|无': 1, '无袖|飞飞袖': 0.85 },
    dress_shape: { 收腰扩摆: 1, 直落不扩: 0.8, 贴身包住: 0.6 },
    color: { '黑|中饱和|中': 1, '蓝|中饱和|中': 0.9, '红|中饱和|中': 0.85, '多色|中饱和|中': 0.85, '绿|中饱和|中': 0.8, '粉|中饱和|中': 0.8 },
    length: { 及臀: 1, 大腿中: 0.9 },
    collar: { V领: 1, 方领: 0.85, 挂脖: 0.8, 心形领: 0.8 },
  },
};
const SCORE_COLS = { motif: '图案分', texture: '面料分', sleeve: '袖子分', dress_shape: '裙型分', color: '色彩分', length: '长度分', collar: '领口分' };

/** 品牌 → 打分画像 CSV（表头 + 行），给 /api/brands/:id/language/import。 */
export function scoredRows(brandName) {
  const L = IMPORTED_LANG[brandName];
  if (!L) return null;
  const lists = Object.fromEntries(Object.keys(SCORE_COLS).map((axis) => [axis, Object.entries(L[axis])]));
  const n = Math.max(...Object.values(lists).map((l) => l.length), 18);
  const headers = ['款名', 'motif', 'texture', 'dress_shape', 'length', 'collar', 'sleeve_length', 'sleeve_shape', 'color_family', 'color_saturation', 'color_value', ...Object.values(SCORE_COLS), '总分', '核心签名词'];
  const products = BRAND_PRODUCTS.filter((p) => p.brand === brandName);
  const rows = [];
  for (let i = 0; i < n; i++) {
    const pick = (axis) => lists[axis][i % lists[axis].length];
    const [motif, sm] = pick('motif'); const [texture, st] = pick('texture'); const [shape, ss] = pick('dress_shape');
    const [length, sl] = pick('length'); const [collar, sc] = pick('collar');
    const [sleeve, sv] = pick('sleeve'); const [sleeveLength, sleeveShape] = sleeve.split('|');
    const [color, scol] = pick('color'); const [cf, cs, cv] = color.split('|');
    const total = round2(0.22 * sm + 0.2 * st + 0.18 * sv + 0.14 * ss + 0.12 * scol + 0.1 * sl + 0.04 * sc);
    const name = products[i % Math.max(1, products.length)]?.title || `${brandName} #${i + 1}`;
    rows.push([name, motif, texture, shape, length, collar, sleeveLength, sleeveShape === '无' ? '' : sleeveShape, cf, cs, cv, sm, st, sv, ss, scol, sl, sc, total, i % 3 === 0 ? L.words : L.words.split('|')[0]]);
  }
  return { headers, rows };
}

// ---------- TK 商品（官方导出 50 条，按近 7 天销量降序） ----------
const SHOPS = ['Sunlit Cove Swim', 'Isla Mar Boutique', 'Palmera Swimwear', 'Wavecrest Wear', 'Brightshore Official', 'Cora Bay Store', 'Drift & Dune', 'Sandpiper Swim Co', 'Halcyon Beachwear', 'Marea Studio US', 'Lagoon Lane', 'Saltwater Muse'];
// [标题, 店铺下标, 价格, 款式族, 主色, 覆盖, 商品级选项]
const TK = [
  ['Women\'s Ruffle Trim One Piece Swimsuit Tummy Control Square Neck Floral Bathing Suit', 0, 29.99, 'ruffleFloral', '红', {}, { creators: 286, listed: '2025/10/14' }],
  ['Crochet Lace Up One Piece Swimsuit Women Boho Cutout V Neck Beach Bathing Suit', 1, 34.99, 'crochet', '白', {}, { creators: 174, listed: '2025/12/03' }],
  ['Tiered Skirted Swim Dress Ditsy Floral Sweetheart Neck One Piece Swimsuit', 2, 24.99, 'ditsySkirt', '蓝', {}, { creators: 152, listed: '2025/11/21' }],
  ['Ribbed Square Neck One Piece Swimsuit for Women High Cut Low Back Bathing Suit', 3, 27.99, 'ribbed', '黑', {}, { creators: 133, listed: '2025/08/30' }],
  ['Puff Sleeve Gingham One Piece Swimsuit Smocked Square Neck Retro Bathing Suit', 4, 32.99, 'puffGingham', '粉', {}, { creators: 98, listed: '2026/01/09' }],
  ['Plus Size Ruched Tummy Control One Piece Swimsuit V Neck Floral Swimwear', 5, 36.99, 'plusRuched', '蓝', { dress_shape: '贴身包住', fit: '贴身' }, { creators: 121, listed: '2025/09/17' }],
  ['Polka Dot Halter One Piece Swimsuit Retro Bow Front Vintage Bathing Suit', 6, 26.99, 'dotHalter', '黑', {}, { creators: 87, listed: '2025/07/22' }],
  ['Striped Off Shoulder One Piece Swimsuit Women Ribbed Bardot Bathing Suit', 7, 28.99, 'stripe', '蓝', {}, { creators: 76, listed: '2026/02/11' }],
  ['Sculpting Plunge V Neck One Piece Swimsuit Tummy Control Swimwear', 8, 39.99, 'sculpt', '黑', {}, { creators: 112, listed: '2025/06/05' }],
  ['Floral Flutter Strap One Piece Swimsuit Ruffle Hem Skirted Bathing Suit', 0, 22.99, 'ruffleFloral', '橙', {}, { creators: 64, listed: '2026/03/02' }],
  ['Shimmer Bandeau One Piece Swimsuit Strapless Glitter Cutout Pool Party Swimwear', 9, 31.99, 'shimmer', '金属', {}, { creators: 58, listed: '2025/11/02' }],
  ['Leopard Print V Neck One Piece Swimsuit High Leg Cheeky Night Out Bodysuit', 10, 21.99, 'animal', '棕卡其', {}, { creators: 71, listed: '2025/05/19' }],
  ['Tie Dye One Shoulder One Piece Swimsuit Cutout Ribbed Summer Swimwear', 11, 25.99, 'tieDye', '多色', {}, { creators: 45, listed: '2026/04/08' }],
  ['Long Sleeve Mesh Panel One Piece Swimsuit Zip Front Rash Guard Surf Swimwear', 3, 33.99, 'mesh', '黑', {}, { creators: 39, listed: '2025/12/27' }],
  ['Smocked Ruffle Gingham Swim Dress One Piece Bathing Suit', 4, 35.99, 'puffGingham', '黄', { sleeve_length: '无袖', sleeve_shape: '飞飞袖', length: '大腿中', decorations: ['smocking', 'ruffle'] }, { creators: 52, listed: '2026/02/26' }],
  ['Women\'s Twist Front Cutout One Piece Swimsuit Ribbed High Cut Bathing Suit', 7, 23.99, 'ribbed', '绿', {}, { creators: 48, listed: '2025/10/30' }],
  ['Crochet Trim Halter One Piece Swimsuit Floral Boho Backless Bathing Suit', 1, 18.99, 'crochet', '米杏', { motif: '大花卉', collar: '挂脖' }, { creators: 44, listed: '2026/01/18' }],
  ['Plus Size Skirted One Piece Swimsuit Ditsy Floral Modest Swimwear', 5, 38.99, 'ditsySkirt', '黑', { body: '大码', color_saturation: '低饱和', color_value: '深' }, { creators: 2, listed: '2025/09/02' }],
  ['Maternity One Piece Swimsuit Ruched Side Floral Pregnancy Bathing Suit', 2, 34.99, 'plusRuched', '粉', { body: '孕期', dress_shape: '贴身包住', fit: '贴身' }, { creators: 23, listed: '2025/08/14' }],
  ['Square Neck Ribbed One Piece Swimsuit Belted Retro Swimwear for Women', 9, 30.99, 'ribbed', '米杏', { color_value: '浅', decorations: ['belt'] }, { creators: 37, listed: '2025/07/08' }],
  ['Ruffle Shoulder Floral One Piece Swimsuit Lace Up Back Vacation', 6, 42.99, 'ruffleFloral', '多色', { collar: '一字领' }, { creators: 2, listed: '2026/03/15' }],
  ['Black High Neck One Piece Swimsuit Cut Out Racerback Athletic Swimwear', 8, 26.99, 'mesh', '黑', { sleeve_length: '无袖', sleeve_shape: '无', texture: '针织弹力' }, { creators: 31, listed: '2025/04/26' }],
  ['Valentine\'s Day Heart Print One Piece Swimsuit Sweetheart Neck', 10, 27.99, 'dotHalter', '红', { collar: '心形领', motif: '几何', color_saturation: '高饱和', color_value: '中' }, { creators: 19, listed: '2026/01/22' }],
  ['Striped Long Sleeve One Piece Swimsuit Zip Front Surf Swimwear', 11, 37.99, 'stripe', '白', { sleeve_length: '长袖', sleeve_shape: '合身', collar: '高领', color_saturation: '低饱和', color_value: '浅' }, { creators: 26, listed: '2025/06/30' }],
  ['Floral Print V Neck One Piece Swimsuit Wrap Tummy Control Bathing Suit', 0, 45.99, 'ruffleFloral', '红', { collar: 'V领', sleeve_shape: '无', decorations: [] }, { creators: 1, listed: '2026/09/20' }],
  ['Gingham Bow Front One Piece Swimsuit Square Neck Sweet Bathing Suit', 4, 29.99, 'puffGingham', '粉', { sleeve_length: '无袖', sleeve_shape: '无', decorations: ['bow'] }, { creators: 34, listed: '2025/12/12' }],
  ['Solid Scoop Back One Piece Swimsuit Basic Everyday Swimwear for Women', 3, 19.99, 'ribbed', '黑', { collar: 'U领', sp3: false }, { creators: 28, listed: '2025/03/18' }],
  ['Tropical Leaf Print One Piece Swimsuit Halter Plunge Beach Bathing Suit', 11, 33.99, 'ruffleFloral', '绿', { collar: '挂脖', sleeve_shape: '无', dress_shape: '直落不扩', color_saturation: '中饱和' }, { creators: 15, listed: '2025/03/02', sales30: 64 }],
  ['Color Block Ribbed One Piece Swimsuit Square Neck High Cut Swimwear', 7, 31.99, 'ribbed', '多色', { motif: '拼接撞色', color_saturation: '中饱和', color_value: '中' }, { creators: 29, listed: '2025/11/11' }],
  ['Eyelet Ruffle One Piece Swimsuit White Square Neck Bathing Suit', 1, 24.99, 'ruffleFloral', '白', { motif: '纯色', texture: '镂空花型', color_saturation: '低饱和', color_value: '浅' }, { creators: 33, listed: '2026/02/03' }],
  ['Shirred Balloon Sleeve One Piece Swimsuit Floral Square Neck Swimwear', 2, 36.99, 'puffGingham', '粉', { motif: '小碎花' }, { creators: 2, listed: '2026/02/20' }],
  ['Plus Size Halter One Piece Swimsuit Tummy Control Polka Dot Swimwear', 5, 37.99, 'dotHalter', '黑', { body: '大码' }, { creators: 21, listed: '2025/09/25' }],
  ['Strapless Twist Bandeau One Piece Swimsuit Solid Cheeky Swimwear', 9, 22.99, 'sculpt', '红', { collar: '抹胸', color_saturation: '高饱和', color_value: '中' }, { creators: 18, listed: '2025/10/06' }],
  ['Metallic Shine Square Neck One Piece Swimsuit Ruched Back Pool Party Swimwear', 10, 29.99, 'shimmer', '金属', { collar: '方领' }, { creators: 17, listed: '2026/01/30' }],
  ['Paisley Print One Piece Swimsuit Lace Up Front Boho Bathing Suit', 6, 24.99, 'print', '橙', { motif: '佩斯利', collar: 'V领', rulers: ['柔', '繁', '经典'], color_saturation: '高饱和' }, { creators: 14, listed: '2025/08/08' }],
  ['Ruffle Strap Polka Dot One Piece Swimsuit Sweetheart Neck Retro Swimwear', 6, 28.99, 'dotHalter', '红', { collar: '心形领', sleeve_shape: '飞飞袖', decorations: ['ruffle'], color_saturation: '高饱和', color_value: '中' }, { creators: 24, listed: '2026/01/05' }],
  ['Ribbed Halter Neck One Piece Swimsuit Open Back Minimalist Swimwear', 3, 34.99, 'ribbed', '米杏', { collar: '挂脖', color_value: '浅' }, { creators: 22, listed: '2025/09/09' }],
  ['Seersucker Stripe One Piece Swimsuit Square Neck Belted Swimwear', 7, 32.99, 'stripe', '绿', { collar: '方领', texture: '哑光平纹', decorations: ['belt'], color_saturation: '低饱和' }, { creators: 16, listed: '2026/02/14' }],
  ['Floral Underwire One Piece Swimsuit Push Up Sweetheart Neck Bathing Suit', 0, 40.99, 'ruffleFloral', '红', { collar: '心形领', sleeve_shape: '无', dress_shape: '贴身包住', fit: '贴身', texture: '光泽垂坠' }, { creators: 13, listed: '2025/12/19' }],
  ['Zebra Print One Shoulder One Piece Swimsuit Asymmetric Cutout Swimwear', 10, 24.99, 'animal', '黑', { collar: '一字领' }, { creators: 12, listed: '2025/07/27' }],
  ['Tie Front Cutout One Piece Swimsuit Floral Vacation Resort Swimwear', 11, 22.99, 'ruffleFloral', '橙', { collar: 'V领', sleeve_shape: '无', dress_shape: '直落不扩' }, { creators: 15, listed: '2026/03/28' }],
  ['Lace Trim Scoop Neck One Piece Swimsuit Vintage Inspired Bathing Suit', 1, 39.99, 'crochet', '黑', { collar: 'U领', color_value: '深', sp3: false }, { creators: 11, listed: '2025/10/21' }],
  ['Geometric Print High Neck One Piece Swimsuit Zip Front Swimwear', 8, 28.99, 'print', '蓝', {}, { creators: 9, listed: '2025/06/16' }],
  ['Ditsy Floral Tie Shoulder One Piece Swimsuit Smocked Bathing Suit', 2, 23.99, 'ditsySkirt', '粉', { collar: '细吊带', sleeve_shape: '无', dress_shape: '直落不扩', length: '及臀', color_value: '浅', decorations: ['smocking'] }, { creators: 10, listed: '2026/04/02' }],
  ['Solid Long Torso One Piece Swimsuit Tall Women Square Neck Swimwear', 3, 35.99, 'ribbed', '绿', {}, { creators: 8, listed: '2025/11/26' }],
  ['Teen Girls One Piece Swimsuit Cute Floral Ruffle Bathing Suit', 4, 18.99, 'ruffleFloral', '粉', { color_saturation: '中饱和', color_value: '浅' }, { creators: 7, listed: '2026/04/18' }],
  ['Ombre Tie Dye V Neck One Piece Swimsuit Lace Up Swimwear', 11, 23.99, 'tieDye', '紫', { collar: 'V领' }, { creators: 6, listed: '2026/05/06' }],
  ['Cross Back Ribbed One Piece Swimsuit Scoop Neck Swimwear', 9, 25.99, 'ribbed', '灰', { collar: 'U领' }, { creators: 5, listed: '2025/05/03' }],
  ['Sweetheart Neck Floral One Piece Swimsuit Corset Style Lace Up Swimwear', 6, 30.99, 'ruffleFloral', '红', { collar: '心形领' }, { creators: 4, listed: '2026/10/24' }],
  ['Basic Racerback One Piece Swimsuit Sport Training Swimwear', 8, 18.99, 'ribbed', '黑', { collar: 'U领' }, { creators: 3, listed: '2026/09/29' }],
];

function makeId(i) {
  const r = rng(9000 + i * 7919);
  let s = '17294';
  while (s.length < 19) s += Math.floor(r() * 10);
  return s;
}

export const TK_PRODUCTS = TK.map(([title, shop, price, fam, color, over, opts], i) => {
  const r = rng(424242 + i * 131);
  const id = makeId(i);
  const spec = { ...FAM[fam], ...over };
  // 近 7 天销量按导出顺序递减（官方导出按近 7 天销量降序）
  // 11 月底导出：泳衣淡季，近 30 天比夏天的日销低；累计销量覆盖 3–8 月的旺季
  const s7 = opts.zero ? 0 : Math.round(620 * Math.pow(0.968, i) * (0.97 + r() * 0.06)) + (49 - i);
  const s30 = opts.zero ? 0 : (opts.sales30 ?? Math.round(s7 * (3.9 + r() * 0.6)));
  const total = opts.zero ? Math.round(10 + r() * 30) : Math.round(s30 * (11 + r() * 9));
  const p = Number(price);
  const listed = opts.listed;
  const reviews = Math.max(0, Math.round(total * (0.008 + r() * 0.01)));
  return {
    rank: i + 1, id, title, shop: SHOPS[shop], price: p, priceMin: round2(p - 2), priceMax: round2(p + 3),
    sales7: s7, sales30: s30, salesTotal: total, gmv7: round2(s7 * p * 0.96), gmv30: round2(s30 * p * 0.96), gmvTotal: round2(total * p * 0.95),
    creators: opts.creators, videos: Math.round(opts.creators * (2.4 + r() * 2)) + (opts.zero ? 2 : 0), lives: Math.round(opts.creators * r() * 0.15),
    rating: round2(4.2 + r() * 0.6), reviews, commission: `${[10, 12, 15, 18, 20][Math.floor(r() * 5)]}%`, listed,
    color, vision: vision(spec, color), cover: cover(id),
  };
});
// 导出表按近 7 天销量降序：抖动之后再保证严格递减
for (let i = 1; i < TK_PRODUCTS.length; i++) {
  const p = TK_PRODUCTS[i];
  const prev = TK_PRODUCTS[i - 1].sales7;
  if (p.sales7 >= prev && p.sales7 > 0) { p.sales7 = prev - 1 - (i % 3); p.gmv7 = round2(p.sales7 * p.price * 0.96); }
}
export const P1 = TK_PRODUCTS[0];
export const P2 = TK_PRODUCTS[1];
export const P3 = TK_PRODUCTS[2];
// 详情页里显示的评论总数（P2 评论少，首页就是最后一页）
TK_PRODUCTS[0].reviews = 312;
TK_PRODUCTS[1].reviews = 38;
TK_PRODUCTS[2].reviews = 1046;

/** 官方导出 xlsx 的工作表（说明行 + 表头 + 50 行；商品Id 是文本）。 */
export function exportSheet() {
  const headers = ['商品Id', '商品名称', '店铺名称', '封面图片', '分类', '价格区间(USD)', '均价(USD)', '近7天销量', '近30天销量', '总销量', '近7天GMV(USD)', '近30天GMV(USD)', '总GMV(USD)', '带货达人数', '视频数', '直播数', '评分', '评论数', '佣金率', '预估上架时间'];
  const rows = TK_PRODUCTS.map((p) => [p.id, p.title, p.shop, p.cover, '一片式泳衣', `$${p.priceMin.toFixed(2)} - ${p.priceMax.toFixed(2)}`, p.price, p.sales7, p.sales30, p.salesTotal, p.gmv7, p.gmv30, p.gmvTotal, p.creators, p.videos, p.lives, p.rating, p.reviews, p.commission, p.listed]);
  return {
    name: '商品列表',
    headers: ['EchoTik 商品库导出 · 美国站 · 运动与户外 > 泳装&冲浪服&潜水服 > 一片式泳衣 · 预估上架时间 2025/01/01–2026/10/31 · 按近 7 天销量降序'],
    rows: [[`导出时间 ${EXPORT_DATE} 09:12 · 共 ${TK_PRODUCTS.length} 条`], [], headers, ...rows],
  };
}

/** 视觉模型看图：图片链接 → 打标结果（找不到就给一个中性的结果）。 */
export function visionFor(url) {
  const id = (String(url).match(/\/cover\/([^/?#.]+)/) || [])[1];
  const tk = TK_PRODUCTS.find((p) => p.id === id);
  if (tk) return tk.vision;
  const bp = BRAND_PRODUCTS.find((p) => p.code === id);
  if (bp) return bp.vision;
  return vision(FAM.ribbed, '黑');
}

// ---------- 详情页采集（Ego 脚本每款回传的 item） ----------
const REVIEW_TEXT = {
  1: {
    P1: ['Runs small, I\'m usually a medium and had to size up.', 'The white flowers are see-through once it\'s wet.', 'Padding moves around after one wash.', 'Straps dig in and they are not adjustable.', 'Way too tight in the torso.', 'Seams on the ruffle started unraveling.', 'Runs small and the bust has no support.'],
    P2: ['The crochet snagged on the pool chair the first day.', 'Completely see-through when wet, the lining is too thin.', 'Runs small, I had to return for an XL.', 'Ties came undone in the waves, not secure.', 'Cups keep folding over, padding moves.'],
    P3: ['Skirt is way too short, it doesn\'t cover anything like the photo.', 'Runs small in the chest, the padding moves all over.', 'Fabric is thin and see-through in the sun.', 'Straps dig in and leave red marks.', 'Torso is too short for me, kept riding up.', 'Color is way more purple than the picture.', 'Stitching came loose at the side seam after one wear.', 'Runs small. Order two sizes up.', 'Material feels cheap and pilled after a week.', 'The tummy control is non-existent, very thin.', 'Smells like chemicals out of the bag.'],
  },
  2: {
    P1: ['Cute print but it runs small, the M felt like an XS.', 'Pretty, but the padding moves and I had to cut them out.', 'Straps dig in after an hour, wish they were adjustable.', 'Fabric is a bit see-through in the light color.', 'Love the ruffle but the back is too low for me.', 'Size chart is off, runs small in the bust.'],
    P2: ['Pretty but runs small, size up.', 'Lining is thin, slightly see-through.', 'The lace-up keeps loosening.', 'Too tight on the hips.'],
    P3: ['Runs small, size up one.', 'Skirt is shorter than expected.', 'Padding moves when swimming.', 'Thin material, not what I expected.', 'Straps are too long and dig in when tied.', 'Color is different from the photo.', 'Tight in the chest area.', 'Nice print but runs small.', 'The seams are rough and itchy.'],
  },
  3: ['It\'s okay. Cute print but the fabric is thinner than I expected.', 'Fit is fine but the cups are a little small.', 'Nice for the price, nothing special.', 'Okay suit, the color is a bit brighter in person.', 'Decent, but I had to size up.', 'Fits okay, the straps could be more supportive.', 'Pretty but not as thick as my other swimsuits.', 'Good for lounging, not for actual swimming.', 'Cute design, the back is lower than I like.', 'Average quality, but it looks nice in photos.', 'The ruffle is cute, the torso is a little short on me.', 'Fine for one vacation, not sure how long it will last.', 'Arrived quickly, fit is just okay.', 'Love the color, wish the lining was thicker.'],
  4: ['Really cute and flattering, just a little snug in the bust.', 'Love the print! Fits true to size for me.', 'Comfortable and the tummy control works.', 'Got lots of compliments on vacation.', 'Good quality for the price, will order another color.', 'Flattering cut, the ruffle hides my tummy.', 'Wore it to the lake all weekend, held up well.', 'Very cute, I would size up if you are between sizes.', 'Square neck is so flattering on me.', 'Pretty colors and comfy to wear all day.', 'Great suit for the price, straps stay put.', 'My daughter and I both ordered one, we love them.'],
  5: ['Obsessed! So flattering and the color is gorgeous.', 'Perfect for our beach trip, got so many compliments.', 'Fits like a dream, true to size.', 'The quality is amazing for the price.', 'Finally a swimsuit that makes me feel confident.', 'Super cute and comfortable, bought two.', 'Looks so expensive, nobody believed it was from TikTok Shop.', 'Hides everything I wanted hidden. Love it.', 'Bought it for my honeymoon and it photographed beautifully.', 'Soft fabric and it dries fast.'],
};
const SKUS = {
  P1: ['Coral Floral / S', 'Coral Floral / M', 'Coral Floral / L', 'Sunset Floral / M', 'Sunset Floral / XL'],
  P2: ['Ivory / S', 'Ivory / M', 'Ivory / L', 'Black / M'],
  P3: ['Blue Ditsy / S', 'Blue Ditsy / M', 'Blue Ditsy / L', 'Pink Ditsy / M', 'Pink Ditsy / XL'],
};
const DETAIL_PLAN = {
  // key: [评论星级分布（首页，低星在前）, 每日销量基数, 峰值, 详情页里的其他字段]
  [P1.id]: { key: 'P1', ratings: [7, 6, 15, 22, 0], base: 36, peak: 186, peakDay: 112, creators: '286', videos: '1,204', lives: '37', growth: '+18.6%', age: '2025/10/14', sku: '24', price: '$27.99 - 32.99', last: false },
  [P2.id]: { key: 'P2', ratings: [5, 4, 5, 9, 15], base: 12, peak: 64, peakDay: 176, creators: '174', videos: '612', lives: '12', growth: '+9.4%', age: '2025/12/03', sku: '12', price: '$32.99 - 37.99', last: true },
  [P3.id]: { key: 'P3', ratings: [11, 9, 30, 0, 0], base: 30, peak: 150, peakDay: 104, creators: '152', videos: '738', lives: '21', growth: '+4.1%', age: '2025/11/21', sku: '20', price: '$22.99 - 27.99', last: false, missing: ['2026-05-12', '2026-05-13', '2026-05-14', '2026-05-15', '2026-05-16', '2026-05-17', '2026-05-18'] },
};

function dailyFor(id, plan, days) {
  const r = rng(hashStr(`daily-${id}`));
  return days.map((date, d) => {
    const bell = Math.exp(-((d - plan.peakDay) ** 2) / (2 * 42 ** 2));
    const weekly = 1 + 0.12 * Math.sin((2 * Math.PI * d) / 7 + 1.3);
    const units = Math.max(0, Math.round((plan.base + plan.peak * bell) * weekly * (0.88 + r() * 0.24)));
    return { date, units };
  });
}

function reviewsFor(id, plan) {
  const r = rng(hashStr(`reviews-${id}`));
  const rows = [];
  const start = Date.UTC(2026, 3, 18);
  const span = Date.UTC(2026, 10, 26) - start;
  plan.ratings.forEach((count, k) => {
    const rating = k + 1;
    const pool = rating <= 2 ? REVIEW_TEXT[rating][plan.key] : REVIEW_TEXT[rating];
    for (let i = 0; i < count; i++) {
      const text = pool[i % pool.length];
      const time = new Date(start + Math.floor(r() * span)).toISOString().slice(0, 10);
      const sku = SKUS[plan.key][Math.floor(r() * SKUS[plan.key].length)];
      const media = rating <= 2 && i % 3 === 0 ? [`https://demo.invalid/review/${id}-${rows.length + 1}.jpg`] : (rating >= 4 && i % 5 === 1 ? [`https://demo.invalid/review/${id}-${rows.length + 1}.jpg`] : []);
      // 有的评论只打了星没写字（3 星及以上偶尔出现）
      rows.push({ position: rows.length + 1, text: rating >= 3 && i % 6 === 5 ? null : text, rating, sku, time, media });
    }
  });
  return rows;
}

/** 一款的完整采集结果（和 Ego 脚本 __EGO_ITEM__ 行一样的结构）。 */
export function detailItem(id, { start = DETAIL_RANGE.start, end = DETAIL_RANGE.end, rank = null, complete = [] } = {}) {
  const plan = DETAIL_PLAN[id];
  const p = TK_PRODUCTS.find((x) => x.id === id);
  if (!plan || !p) return null;
  const days = rangeDays(start, end);
  const full = dailyFor(id, plan, days);
  const sum = full.reduce((a, x) => a + x.units, 0);
  const daily = plan.missing ? full.filter((x) => !plan.missing.includes(x.date)) : full;
  const rows = reviewsFor(id, plan);
  const has = (d) => complete.includes(d);
  // 工具包：已经 complete 的数据集不再读（概览在每日销量没齐时照样读，给对账用）
  const want = { overview: !(has('detail_overview') && has('daily_sales')), daily: !has('daily_sales'), reviews: !has('reviews') };
  const r = rng(hashStr(`ms-${id}`));
  const ms = { navigation: 2100 + Math.round(r() * 1800) };
  if (want.overview) ms.overview = 3800 + Math.round(r() * 2400);
  if (want.daily) ms.daily = 36000 + Math.round(r() * 14000);
  if (want.reviews) ms.reviews = 8200 + Math.round(r() * 5200);
  const overview = want.overview ? {
    date: rangeLabel(start, end), sales: salesDisplay(sum), gmv: `$${salesDisplay(Math.round(sum * p.price * 0.94))}；较上期 ${plan.growth}`,
    creators: plan.creators, videos: plan.videos, lives: plan.lives, price: plan.price, shipping: '$0.00', commission: p.commission, description: null,
    promotion: '视频', age: plan.age, sku: plan.sku, reviewCount: p.reviews.toLocaleString('en-US'), title: p.title,
  } : null;
  const reviews = want.reviews ? { pageSize: 50, pageNo: 1, last: plan.last, rows, emptyEvidence: null, loading: false, sort: 'ascending', starColumn: 2, sortEvidence: 'header_ascending' } : null;
  return {
    id, rank, url: `https://echotik.live/products/${id}`, overview, daily: want.daily ? daily : null, reviews, issues: {}, ms,
    elapsedMs: Object.values(ms).reduce((a, b) => a + b, 0) + 1500 + Math.round(r() * 2500),
  };
}

// ---------- 竞品（以图搜款导出的格式） ----------
export function competitorRows() {
  const r = rng(77);
  const names = ['Floral Ruffle One Piece Swimsuit Square Neck', 'Women Ruffled Floral Bathing Suit Tummy Control', 'Square Neck Flutter Strap Swimsuit Print', 'Ruffle Trim Retro One Piece Swimwear', 'Floral Skirted Swimsuit Tummy Control', 'Coral Print Ruffle Bathing Suit Women', 'Vintage Floral One Piece Ruffle Swimsuit', 'Flounce Floral Monokini Square Neck', 'Ruffle Hem One Piece Swimsuit Floral', 'Tummy Control Ruffle Floral Swimwear', 'Ruched Floral One Piece Swimsuit Ruffle', 'Square Neck Floral Swimsuit Flutter Sleeve'];
  const shops = ['Bayside Swim Shop', 'Coralline Store', 'Sunny Isle Wear', 'Pelican Beach Co', 'Tidepool Fashion', 'Azure Coast Shop', 'Breeze & Bloom', 'Ocean Ivy Store', 'Golden Hour Swim', 'Laguna Lux', 'Seaside Sisters', 'Palm Daze'];
  const prices = [29.99, 26.99, 24.99, 31.99, 22.99, 27.99, 34.99, 19.99, 28.99, 25.99, 33.99, 17.99];
  const sales = [5240, 3120, 2890, 1980, 1760, 1430, 1210, 980, 860, 640, 520, 410];
  const headers = ['product_id', 'title', 'shop', 'price', 'shipping_price', 'sales_90d', 'gmv_30d', 'cover', 'url'];
  const rows = names.map((title, i) => {
    let id = '17295';
    while (id.length < 19) id += Math.floor(r() * 10);
    const ship = i % 4 === 2 ? 3.99 : 0;
    return [id, title, shops[i], prices[i].toFixed(2), ship.toFixed(2), String(sales[i]), (sales[i] * prices[i] * 0.35).toFixed(2), cover(id), `https://echotik.live/products/${id}`];
  });
  return { headers, rows: rows.slice(0, 9) };
}

// ---------- 大模型：卖点文案初稿 ----------
export function copyReplyFor(productId) {
  if (productId === P2.id) {
    return {
      positioning: { cn: '度假感钩花连体泳衣：系带收腰、镂空透气，拍照有层次', en: 'The crochet one-piece made for golden-hour beach photos.' },
      evidence: [
        { 卖点: '钩花镂空', TK标题: 'Crochet Lace Up', 好评: '拍照很出片', 差评: '钩花容易勾丝', 品牌怎么说: '手工钩花的度假感', 我们怎么用: '主图特写钩花纹理，面料改成抗勾丝纱线' },
        { 卖点: '系带可调', TK标题: 'Lace Up', 好评: '腰线好看', 差评: '系带会松', 品牌怎么说: '可调节系带', 我们怎么用: '系带加防滑扣' },
        { 卖点: '里衬加厚', TK标题: 'Bathing Suit', 好评: '', 差评: '湿了会透', 品牌怎么说: '双层内衬', 我们怎么用: '改双层里布，详情页写“遇水不透”实测' },
        { 卖点: '尺码包容', TK标题: 'Women', 好评: '', 差评: '偏小', 品牌怎么说: '', 我们怎么用: '尺码表标注“建议拍大一码”' },
        { 卖点: '海边场景', TK标题: 'Beach', 好评: '度假穿很合适', 差评: '', 品牌怎么说: '度假必备', 我们怎么用: '场景图用海边日落' },
      ],
      priorities: [
        { 优先级: 1, 卖点中文: '钩花镂空，度假氛围', 英文短句: 'Hand-crochet look, beach-ready', 证据: 'TK 标题 + 好评', 能不能直接用: '可以直接用' },
        { 优先级: 2, 卖点中文: '双层里衬不透', 英文短句: 'Fully lined, no see-through', 证据: '差评痛点（湿了会透）', 能不能直接用: '改良后才能用' },
        { 优先级: 3, 卖点中文: '系带收腰', 英文短句: 'Adjustable lace-up waist', 证据: 'TK 标题', 能不能直接用: '可以直接用' },
        { 优先级: 4, 卖点中文: '尺码建议清楚', 英文短句: 'Size up for a relaxed fit', 证据: '差评（偏小）', 能不能直接用: '改良后才能用' },
        { 优先级: 5, 卖点中文: '海边拍照好看', 英文短句: 'Made for vacation photos', 证据: '好评', 能不能直接用: '可以直接用' },
      ],
      mainImages: Array.from({ length: 9 }, (_, i) => ({ 图: `主图${i + 1}`, 画面: ['白底正面', '模特海边正面', '背面系带', '钩花特写', '里衬特写', '侧面腰线', '尺码表', '多色合集', '场景图'][i], 图上文字EN: ['', 'Crochet Beach Glow', 'Lace-Up Back', 'Hand-Crochet Look', 'Fully Lined', 'Defined Waist', 'Size Guide', '4 Colors', 'Sunset Ready'][i], 中文: '', 解决什么: ['', '度假氛围', '腰线', '质感', '透不透', '显瘦', '尺码', '选色', '场景'][i] })),
      detailModules: [
        { 顺序: 1, 模块: '版型', 内容: '直身版型 + 系带收腰', 对应买家问题: '显不显瘦' },
        { 顺序: 2, 模块: '面料与里衬', 内容: '抗勾丝钩花 + 双层里布', 对应买家问题: '会不会透、勾丝' },
        { 顺序: 3, 模块: '尺码', 内容: '建议拍大一码，附实测', 对应买家问题: '偏小' },
        { 顺序: 4, 模块: '场景', 内容: '海边、度假、泳池', 对应买家问题: '适合哪里穿' },
        { 顺序: 5, 模块: '洗护', 内容: '手洗、平铺晾干', 对应买家问题: '怎么保养' },
      ],
    };
  }
  return {
    positioning: { cn: '会“藏肉”的荷叶边印花连体泳衣：方领显肩线，度假拍照很出片', en: 'The ruffle-trim floral one-piece that flatters and photographs beautifully.' },
    evidence: [
      { 卖点: '荷叶边遮肚', TK标题: 'Ruffle Trim · Tummy Control', 好评: '荷叶边刚好遮住小肚子', 差评: '', 品牌怎么说: '飘逸荷叶边修饰身形', 我们怎么用: '主图 2 拍侧面荷叶边，写“遮小肚腩”' },
      { 卖点: '方领显肩颈', TK标题: 'Square Neck', 好评: '方领很显瘦', 差评: '', 品牌怎么说: '复古方领', 我们怎么用: '正面主图突出领口' },
      { 卖点: '度假印花', TK标题: 'Floral Print', 好评: '海边拍照很好看', 差评: '浅色花朵遇水透', 品牌怎么说: '手绘感大花', 我们怎么用: '印花改深底色，详情页做遇水实拍' },
      { 卖点: '胸垫固定', TK标题: '', 好评: '', 差评: '胸垫洗后移位', 品牌怎么说: '可拆内衬', 我们怎么用: '改成缝合式胸垫，详情页标“不跑位”' },
      { 卖点: '可调肩带', TK标题: '', 好评: '', 差评: '肩带勒、不能调', 品牌怎么说: '', 我们怎么用: '加可调节肩带扣' },
      { 卖点: '尺码更准', TK标题: '', 好评: '', 差评: '偏小一码', 品牌怎么说: '', 我们怎么用: '放码时胸围、躯干长 +2cm，尺码表写清楚' },
    ],
    priorities: [
      { 优先级: 1, 卖点中文: '荷叶边遮肚显瘦', 英文短句: 'Ruffles that flatter your shape', 证据: 'TK 标题 + 好评', 能不能直接用: '可以直接用' },
      { 优先级: 2, 卖点中文: '方领修饰肩颈', 英文短句: 'Square neck, sculpted shoulders', 证据: 'TK 标题 + 好评', 能不能直接用: '可以直接用' },
      { 优先级: 3, 卖点中文: '深底印花遇水不透', 英文短句: 'Rich florals, no see-through', 证据: '差评痛点（遇水透）', 能不能直接用: '改良后才能用' },
      { 优先级: 4, 卖点中文: '缝合胸垫不跑位', 英文短句: 'Sewn-in cups stay in place', 证据: '差评痛点（胸垫移位）', 能不能直接用: '改良后才能用' },
      { 优先级: 5, 卖点中文: '可调肩带', 英文短句: 'Adjustable straps for all-day comfort', 证据: '差评痛点（肩带勒）', 能不能直接用: '改良后才能用' },
      { 优先级: 6, 卖点中文: '尺码按实测给建议', 英文短句: 'True-to-size fit guide', 证据: '差评（偏小）', 能不能直接用: '改良后才能用' },
    ],
    mainImages: Array.from({ length: 9 }, (_, i) => ({
      图: `主图${i + 1}`,
      画面: ['白底正面平铺', '模特海边正面全身', '侧面荷叶边特写', '背面', '印花细节', '胸垫与肩带细节', '尺码表', '多色合集', '度假场景图'][i],
      图上文字EN: ['', 'Vacation-Ready Ruffles', 'Flattering Ruffle Trim', 'Low Back, Full Coverage', 'Rich Floral Print', 'Cups Stay Put', 'Find Your Size', '3 Prints', 'Pack It for Your Trip'][i],
      中文: ['', '度假感荷叶边', '荷叶边修饰身形', '低背不走光', '浓郁印花', '胸垫不跑位', '尺码建议', '3 种印花', '旅行必备'][i],
      解决什么: ['', '场景代入', '显瘦', '安全感', '质感', '差评痛点', '偏小', '选色', '场景'][i],
    })),
    detailModules: [
      { 顺序: 1, 模块: '版型', 内容: '方领 + 荷叶边，及臀长度，腹部收紧里布', 对应买家问题: '显不显瘦、遮不遮肚子' },
      { 顺序: 2, 模块: '面料', 内容: '80% 再生锦纶 + 20% 氨纶，深底印花，双层前片', 对应买家问题: '会不会透' },
      { 顺序: 3, 模块: '胸垫与肩带', 内容: '缝合式胸垫、可调肩带', 对应买家问题: '胸垫跑位、肩带勒' },
      { 顺序: 4, 模块: '尺码', 内容: '尺码表 + 模特身高体重 + 偏小建议', 对应买家问题: '选哪个码' },
      { 顺序: 5, 模块: '场景', 内容: '海边度假、泳池、拍照', 对应买家问题: '适合哪里穿' },
      { 顺序: 6, 模块: '洗护', 内容: '冷水手洗，避免暴晒', 对应买家问题: '怎么保养' },
    ],
  };
}

// ---------- 上传的文件名、溶图参数 ----------
export const FILES = {
  brandCsv: '品牌官网商品_6个品牌_P5格式.csv',
  brandLanguageCsv: (name) => `${name.replace(/\s+/g, '_')}_匹配打分.csv`,
  exportXlsx: 'EchoTik商品库导出_一片式泳衣_近7天销量_50条.xlsx',
  competitorCsv: 'QYFTK01_竞品_以图搜款.csv',
  tkAsset: 'TK爆款主图_正面.png',
  brandAsset: '大牌官网参考_正面.png',
  refImages: ['参考_荷叶边细节.png', '参考_配色板.png'],
  compare: 'QYFTK01_fusion_compare.png',
};
export const BRAND_REF = { url: 'https://www.corallostudio.example/products/amalfi-ruffle-trim-square-neck-one-piece', title: 'Amalfi Ruffle-Trim Square-Neck One-Piece', borrow: '荷叶边肩带、方领、手绘感大花' };
export const TK_VIDEO = { kind: 'video', url: 'https://www.tiktok.com/@sunlitcove.demo/video/7438291056713482519', label: '达人试穿 · 海边场景（演示链接）' };
export const REF_LABELS = ['荷叶边细节参考', '配色参考'];
export const PRICING_INPUT = { qualityCostCny: 62 };
