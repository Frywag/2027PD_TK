// 步骤 3：人群 × 场景（× 风格）格子。
// 标准：《女装消费需求格子划分标准 v1（人群 × 场景 × 风格）》2026-12-01：
//   人群 3 格（孕期 → 大码 → 标准码，按顺序判，命中即停）+ 可选身高层；
//   场景 = 着装要求 6 级 × 环境 2 种，居家·户外不存在，共 11 格；多个场合取最正式；默认 休闲·城市；
//   风格 = 线条(柔/直) × 装饰(简/繁) × 时间感(经典/潮流) → S1–S8，看主图判；时间感拿不准默认经典；
//   节日、季节是时间标签，不是场景；性感/闪耀/宽松是属性标签，不是风格。
import { flatAxes } from './tagging.mjs';

export const CROWDS = [
  { key: '孕期', en: 'Maternity', test: /matern|pregnan|nursing|breastfeed|bump[- ]friendly|孕/i },
  { key: '大码', en: 'Plus Size', test: /plus[- ]?size|\bcurvy\b|\b[1-4]x\b|\b(?:1[4-9]|2[0-8])w\b|大码/i },
  { key: '标准码', en: 'Standard / Misses', test: null },
];
export const HEIGHTS = [
  { key: '娇小', en: 'Petite', test: /\bpetite\b/i },
  { key: '高挑', en: 'Tall', test: /\btall\b/i },
  { key: '常规', en: 'Regular', test: null },
];
export const DRESS_CODES = ['运动', '居家', '休闲', '精致休闲', '半正式', '正式'];
export const ENVS = ['城市', '户外'];
export const SCENES = DRESS_CODES.flatMap((d) => ENVS.map((e) => `${d}·${e}`)).filter((s) => s !== '居家·户外');
export const STYLES = [
  { code: 'S1', name: '优雅知性', en: 'Classy Elegant', rulers: ['柔', '简', '经典'] },
  { code: 'S2', name: '摩登柔美', en: 'Modern Feminine', rulers: ['柔', '简', '潮流'] },
  { code: 'S3', name: '浪漫田园/波西米亚', en: 'Romantic Boho', rulers: ['柔', '繁', '经典'] },
  { code: 'S4', name: '甜美少女', en: 'Sweet Coquette', rulers: ['柔', '繁', '潮流'] },
  { code: 'S5', name: '经典基础/通勤学院', en: 'Classic Preppy', rulers: ['直', '简', '经典'] },
  { code: 'S6', name: '极简运动', en: 'Minimal Athleisure', rulers: ['直', '简', '潮流'] },
  { code: 'S7', name: '西部工装', en: 'Western Utility', rulers: ['直', '繁', '经典'] },
  { code: 'S8', name: 'Y2K 街头', en: 'Y2K Streetwear', rulers: ['直', '繁', '潮流'] },
];

// 场合词 → 场景格（标准第五部分）。顺序无关，最后按正式程度取最高。
export const OCCASION_WORDS = [
  { words: /lounge(?:wear)?|pajama|\bwfh\b|sleep/i, scene: '居家·城市', label: '居家' },
  { words: /\bgym\b|yoga|workout|pilates/i, scene: '运动·城市', label: '健身/瑜伽' },
  { words: /tennis|golf|hiking|running/i, scene: '运动·户外', label: '网球/高尔夫/徒步' },
  { words: /\bcasual\b|\bdaily\b|everyday/i, scene: '休闲·城市', label: '日常' },
  { words: /back to school|\bschool\b/i, scene: '休闲·城市', label: '上学返校', time: '返校' },
  { words: /vacation|\btravel\b|\btrip\b/i, scene: '休闲·户外', label: '度假' },
  { words: /\bresort\b/i, scene: '休闲·户外', label: '度假村' },
  { words: /\bbeach\b|cover[- ]?up|\bswim/i, scene: '休闲·户外', label: '海滩' },
  { words: /outdoor|picnic|\bfarm\b/i, scene: '休闲·户外', label: '户外' },
  { words: /\bwork\b|office|business casual|\bcareer\b/i, scene: '精致休闲·城市', label: '通勤' },
  { words: /date night|\bdate\b/i, scene: '精致休闲·城市', label: '约会' },
  { words: /brunch/i, scene: '精致休闲·城市', label: '早午餐' },
  { words: /birthday/i, scene: '精致休闲·城市', label: '生日' },
  { words: /church|sunday/i, scene: '精致休闲·城市', label: '教会/周日' },
  { words: /bridal shower|baby shower/i, scene: '精致休闲·城市', label: '新娘送礼会/婴儿派对' },
  { words: /concert/i, scene: '精致休闲·城市', label: '演唱会' },
  { words: /family photo|photo ?shoot/i, scene: '精致休闲·户外', label: '家庭照' },
  { words: /festival|coachella/i, scene: '精致休闲·户外', label: '音乐节' },
  { words: /country concert/i, scene: '精致休闲·户外', label: '乡村演唱会' },
  { words: /\brodeo\b/i, scene: '精致休闲·户外', label: '牛仔竞技' },
  { words: /\bparty\b|\bclub\b|night out/i, scene: '半正式·城市', label: '派对夜店' },
  { words: /cocktail/i, scene: '半正式·城市', label: '鸡尾酒会' },
  { words: /holiday party/i, scene: '半正式·城市', label: '节日派对' },
  { words: /graduation/i, scene: '半正式·城市', label: '毕业典礼', time: '毕业季' },
  { words: /homecoming/i, scene: '半正式·城市', label: '返校舞会' },
  { words: /wedding guest/i, scene: '半正式·城市', label: '婚礼宾客', time: '婚礼季' },
  { words: /bridesmaid|\bwedding\b/i, scene: '正式·城市', label: '伴娘/婚礼', time: '婚礼季' },
  { words: /\bformal\b|\bgala\b|evening gown|black tie/i, scene: '正式·城市', label: '正式晚宴' },
  { words: /\bprom\b/i, scene: '正式·城市', label: '舞会' },
];
export const TIME_WORDS = [
  ['圣诞', /christmas|xmas/i], ['感恩节', /thanksgiving/i], ['跨年', /new year|\bnye\b/i], ['情人节', /valentine/i], ['复活节', /easter/i],
  ['独立日', /july 4|4th of july|independence day/i], ['万圣节', /halloween/i], ['返校', /back to school/i], ['毕业季', /graduation/i],
];
export const SEASON_WORDS = [['春夏', /spring|summer|sundress/i], ['秋冬', /\bfall\b|autumn|winter|sweater|velvet/i]];
export const STYLE_WORDS = [
  [/\bboho|bohemian|cottagecore|prairie|peasant|\bfolk\b/i, 'S3'],
  [/\bcute\b|\bsweet\b|coquette|princess|\bdoll\b|girly|ballet/i, 'S4'],
  [/old money|preppy/i, 'S5'],
  [/\bbasic\b|minimalist|essential|\bplain\b|\bsimple\b|versatile/i, 'S5'],
  [/athleisure|sporty|clean girl/i, 'S6'],
  [/western|cowgirl|utility|\bdenim\b/i, 'S7'],
  [/\by2k\b|streetwear|grunge|\bgoth|\bpunk\b|\bedgy\b/i, 'S8'],
  [/elegant|classy|sophisticated/i, 'S1'],
];
const SEXY = /\bsexy\b|bodycon|backless|\bsheer\b|cut ?out|plunge|corset/i;
const LOOSE = /\bloose\b|oversized|relaxed|comfy|cozy|flowy/i;
const SHINE = /sequin|glitter|sparkle|metallic/i;
const STUDENT = /\bschool ?girl\b|\bjunior(?:s)?\b|\bteen\b|\bkids?\b|\bgirls'? dress/i;

const levelOf = (scene) => DRESS_CODES.indexOf(scene.split('·')[0]);

/** 按标题决定场景（含拆分规则）。返回 { main, secondary: [], timeTags: [], hits: [] }。 */
export function sceneFromTitle(title = '') {
  const text = String(title);
  const hits = [];
  const timeTags = new Set();
  for (const item of OCCASION_WORDS) {
    if (!item.words.test(text)) continue;
    let scene = item.scene;
    if (item.label === '婚礼宾客') {
      if (/formal|gown|black tie/i.test(text)) scene = '正式·城市';
      if (/garden|beach|outdoor/i.test(text)) scene = `${scene.split('·')[0]}·户外`;
    }
    if (item.label === '度假村' && /dinner|evening/i.test(text)) scene = '精致休闲·户外';
    if (item.label === '生日' && /birthday party/i.test(text)) scene = '半正式·城市';
    if (item.label === '家庭照' && /studio/i.test(text)) scene = '精致休闲·城市';
    if (item.label === '伴娘/婚礼' && /wedding guest/i.test(text)) continue; // 已按婚礼宾客处理
    hits.push({ label: item.label, scene });
    if (item.time) timeTags.add(item.time);
  }
  for (const [tag, pattern] of TIME_WORDS) if (pattern.test(text)) timeTags.add(tag);
  if (!hits.length) return { main: '休闲·城市', secondary: [], timeTags: [...timeTags], hits, defaulted: true };
  const sorted = [...hits].sort((a, b) => levelOf(b.scene) - levelOf(a.scene) || (b.scene.endsWith('户外') ? 1 : 0) - (a.scene.endsWith('户外') ? 1 : 0));
  const main = sorted[0].scene;
  const secondary = [...new Set(sorted.slice(1).map((h) => h.label))];
  return { main, secondary, timeTags: [...timeTags], hits, defaulted: false };
}

/** 风格：优先用看图得到的三把尺子；没有就用视觉标签推断，再用标题风格词兜底。 */
export function styleFor(tags = {}, title = '') {
  const flat = flatAxes(tags);
  const rulers = { ...(tags.rulers || {}) };
  let source = rulers.line && rulers.decoration ? 'vision' : 'inferred';
  if (!rulers.line) {
    const soft = flat.dress_shape === '收腰扩摆' || ['蓬起袖', '飞飞袖', '喇叭袖'].includes(flat.sleeve_shape) || ['光泽垂坠', '轻薄透视', '镂空花型'].includes(flat.texture)
      || (tags.decorations || []).some((d) => ['ruffle', 'tiered', 'smocking', 'ruching'].includes(d)) || /ruffle|flowy|tiered|smock/i.test(title);
    const straight = ['衬衫裙', '背带裙'].includes(flat.garment_type) || ['衬衫领', '翻领'].includes(flat.collar) || flat.texture === '硬挺结构' || /utility|blazer|shirt dress|denim/i.test(title);
    rulers.line = straight && !soft ? '直' : (soft ? '柔' : (flat.dress_shape === '直落不扩' ? '直' : '柔'));
  }
  if (!rulers.decoration) {
    const ornateMotif = ['大花卉', '动物纹', '佩斯利', '扎染', '手绘晕染', '拼接撞色', '字母logo'].includes(flat.motif);
    const crafts = new Set([...(tags.decorations || []), ...(tags.signatureWords || []).filter((w) => !['floral', 'flower'].includes(w))]);
    rulers.decoration = ornateMotif || crafts.size >= 2 ? '繁' : '简';
  }
  if (!rulers.era) rulers.era = /\by2k\b|trendy|viral|tiktok|ballet|coquette|bubble hem|clean girl/i.test(title) ? '潮流' : '经典';
  let style = STYLES.find((s) => s.rulers[0] === rulers.line && s.rulers[1] === rulers.decoration && s.rulers[2] === rulers.era);
  // 没看过图时，标题里明确的风格词作为提示
  if (source !== 'vision') {
    const hint = STYLE_WORDS.find(([pattern]) => pattern.test(title));
    if (hint) { style = STYLES.find((s) => s.code === hint[1]); source = 'title-hint'; }
  }
  return { code: style.code, name: style.name, rulers, source };
}

export function crowdFor(tags = {}, title = '') {
  const body = tags.extra?.body;
  let crowd = CROWDS.find((c) => c.test && c.test.test(title))?.key;
  if (!crowd && body === '孕期') crowd = '孕期';
  if (!crowd && body === '大码') crowd = '大码';
  const height = HEIGHTS.find((h) => h.test && h.test.test(title))?.key || '常规';
  const labels = [];
  if (/modest/i.test(title)) labels.push('端庄');
  if (/small bust|flat chest/i.test(title)) labels.push('小胸');
  if (/curvy/i.test(title)) labels.push('曲线身材');
  return { crowd: crowd || '标准码', height, labels };
}

// 看过图的打标来源（视觉模型、复核、人工、导入的看图结果）
const SEEN = ['vision', 'both', 'recheck', 'manual', 'imported'];
export const seenImage = (tags = {}) => Boolean(tags.vision) || Object.values(tags.axes || {}).some((a) => SEEN.includes(a?.source));
// 三维互相矛盾的组合：运动场景配缎面/亮片/蕾丝，正式场景配针织弹力
const CONFLICTS = [[/^运动/, ['光泽垂坠', '亮片闪光', '镂空花型']], [/^正式/, ['针织弹力']]];

/**
 * 逐维置信度（矩阵式 N05.1/N05.2）：
 *  人群：标题写明 1.0 / 看图身材 0.8 / 默认标准码 0.7；
 *  场景：标题一个场合 0.9 / 多个场合取最正式 0.8 / 没写场合按标准默认休闲·城市 0.6 / 和面料矛盾 0.5；
 *  风格：看图给了三把尺子 0.9 / 看过图、由图上的标签推断 0.7 / 没看过图 = 未判（0.3，只留个猜测）。
 * 低于 0.6 算低置信。
 */
export function gridConfidence({ tags = {}, title = '', crowd, scene, style }) {
  const crowdBy = CROWDS.find((c) => c.test && c.test.test(title)) ? '标题' : crowd.crowd !== '标准码' ? '看图' : '默认';
  const sceneLevels = new Set(scene.hits.map((h) => h.scene));
  let sceneBy = scene.defaulted ? '默认' : sceneLevels.size > 1 ? '多场合取最正式' : '标题';
  let sceneConf = scene.defaulted ? 0.6 : sceneLevels.size > 1 ? 0.8 : 0.9;
  const texture = flatAxes(tags).texture;
  if (CONFLICTS.some(([re, list]) => re.test(scene.main) && list.includes(texture))) { sceneConf = 0.5; sceneBy = `和面料矛盾（${texture}）`; }
  const judged = style.source === 'vision' || style.source === 'manual' || seenImage(tags);
  const styleConf = style.source === 'manual' ? 1 : style.source === 'vision' ? 0.9 : judged ? 0.7 : 0.3;
  return {
    crowd: crowdBy === '标题' ? 1 : crowdBy === '看图' ? 0.8 : 0.7, crowdBy,
    scene: sceneConf, sceneBy,
    style: styleConf, styleBy: style.source === 'manual' ? '人工' : style.source === 'vision' ? '看图三把尺子' : judged ? '看图标签推断' : '未看图',
    styleJudged: judged,
  };
}

/** 给一个商品归格。返回存进 tk_products.grid_json 的对象。 */
export function assignGrid(product = {}) {
  const title = String(product.title || '');
  const tags = product.tags || {};
  const flat = flatAxes(tags);
  const crowd = crowdFor(tags, title);
  const scene = sceneFromTitle(title);
  const style = styleFor(tags, title);
  const conf = gridConfidence({ tags, title, crowd, scene, style });
  const seasons = SEASON_WORDS.filter(([, p]) => p.test(title)).map(([s]) => s);
  if (tags.extra?.season && tags.extra.season !== '四季' && !seasons.includes(tags.extra.season)) seasons.push(tags.extra.season);
  const attrs = {
    露肤度: SEXY.test(title) ? '高' : (tags.extra?.skin || ''),
    合身度: /bodycon|fitted|sheath/i.test(title) || flat.dress_shape === '贴身包住' ? '贴身' : (LOOSE.test(title) ? '宽松' : (tags.extra?.fit || '')),
    面料: SHINE.test(title) ? '闪耀' : (flat.texture || ''),
    花色: flat.motif || '',
    长度: flat.length || '',
  };
  const outOfScope = [];
  if (STUDENT.test(title)) outOfScope.push('学生/童装款');
  if (attrs.合身度 === '贴身') outOfScope.push('贴身款（退货高）');
  if (['连体裤', '套装'].includes(flat.garment_type)) outOfScope.push('非连衣裙');
  return {
    version: 'v1',
    crowd: crowd.crowd,
    height: crowd.height,
    scene: scene.main,
    style: style.code,
    styleName: style.name,
    styleSource: style.source,
    rulers: style.rulers,
    secondaryScenes: scene.secondary,
    timeTags: [...new Set([...scene.timeTags, ...seasons])],
    labels: crowd.labels,
    attrs,
    occasionHits: scene.hits.map((h) => h.label),
    sceneDefaulted: scene.defaulted,
    outOfScope,
    cell: `${crowd.crowd}|${scene.main}`,
    conf,
    styleJudged: conf.styleJudged,
  };
}

/**
 * 机会格子：标准六条全部满足（brand-grid-mapping.md）：
 * ① 格内 ≥10 款；② 头部单品 < 格内 GMV 50%；③ ≥3 款带高价品牌语言（A/B 档）；
 * ④ 这些款的平均 GMV ≥ 格内平均 1.5 倍；⑤ 去掉头部单品后仍 ≥1.5 倍；⑥ 格内至少 1 个潜力款（漏斗通过）。
 * items: [{ productId, cell, gmv, hasLanguage, potential }]
 */
export function opportunityCells(items = [], { minCount = 10, maxTopShare = 0.5, minLanguage = 3, minLift = 1.5, cellKey = 'cell' } = {}) {
  const cells = new Map();
  for (const item of items) {
    const key = item[cellKey];
    if (!key) continue;
    if (!cells.has(key)) cells.set(key, []);
    cells.get(key).push(item);
  }
  const out = [];
  for (const [key, list] of cells) {
    const gmvs = list.map((i) => Number(i.gmv) || 0);
    const total = gmvs.reduce((a, b) => a + b, 0);
    const avg = list.length ? total / list.length : 0;
    const sorted = [...list].sort((a, b) => (Number(b.gmv) || 0) - (Number(a.gmv) || 0));
    const top = sorted[0];
    const topShare = total ? (Number(top?.gmv) || 0) / total : 0;
    const lang = list.filter((i) => i.hasLanguage);
    const noLang = list.filter((i) => !i.hasLanguage);
    const langAvg = lang.length ? lang.reduce((a, i) => a + (Number(i.gmv) || 0), 0) / lang.length : 0;
    const noLangAvg = noLang.length ? noLang.reduce((a, i) => a + (Number(i.gmv) || 0), 0) / noLang.length : 0;
    const rest = list.filter((i) => i !== top);
    const restLang = rest.filter((i) => i.hasLanguage);
    const restAvg = rest.length ? rest.reduce((a, i) => a + (Number(i.gmv) || 0), 0) / rest.length : 0;
    const restLangAvg = restLang.length ? restLang.reduce((a, i) => a + (Number(i.gmv) || 0), 0) / restLang.length : 0;
    const lift = avg ? langAvg / avg : 0;
    const liftNoTop = restAvg ? restLangAvg / restAvg : 0;
    const potential = list.filter((i) => i.potential).length;
    const checks = {
      count: list.length >= minCount,
      topShare: topShare < maxTopShare,
      language: lang.length >= minLanguage,
      lift: lift >= minLift,
      liftNoTop: liftNoTop >= minLift,
      potential: potential >= 1,
    };
    out.push({
      cell: key, count: list.length, gmv: Math.round(total), avgGmv: Math.round(avg), topShare: Math.round(topShare * 100) / 100,
      languageCount: lang.length, languageAvgGmv: Math.round(langAvg), noLanguageAvgGmv: Math.round(noLangAvg),
      lift: Math.round(lift * 100) / 100, liftNoTop: Math.round(liftNoTop * 100) / 100,
      // “格子里有大牌设计语言比没有的卖得更好（3 到 10 倍）”：有语言 vs 没语言的平均 GMV 之比
      languageVsNone: noLangAvg ? Math.round((langAvg / noLangAvg) * 100) / 100 : null,
      potential, checks, opportunity: Object.values(checks).every(Boolean),
      failed: Object.entries(checks).filter(([, ok]) => !ok).map(([k]) => k),
    });
  }
  return out.sort((a, b) => Number(b.opportunity) - Number(a.opportunity) || b.lift - a.lift || b.count - a.count);
}
