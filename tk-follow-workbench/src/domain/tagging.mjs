// 打标方案：兼顾质量、效率、成本。
//  1) 先用标题/描述关键词打一遍（免费、秒出），能确定的轴直接定；
//  2) 只把“看图才能判”的轴、以及关键词判不出或互相矛盾的款交给视觉大模型，每款最多 N 张图、缩到短边 768；
//  3) 两边一致 → 自动通过；不一致 → 以看图为准并标“待复核”；同一张图（按链接）结果缓存，不重复花钱；
//  4) 跑之前先估花费。
// 轴和取值沿用 BuddyLove 匹配实跑用的视觉词表（漏斗_逐款留痕、BuddyLove匹配结果.csv），
// 这样步骤 1 的品牌画像和步骤 2 的商品打标在同一套词表里，步骤 4 可以直接比对。

export const AXES = {
  garment_type: { label: '品类', values: ['连衣裙', '衬衫裙', '背带裙', '连体裤', '套装', '其他'] },
  length: { label: '裙长', values: ['露腰', '及臀', '大腿中', '及膝', '小腿中', '及踝'] },
  dress_shape: { label: '裙型', values: ['收腰扩摆', '直落不扩', '贴身包住'] },
  texture: { label: '面料质感', values: ['光泽垂坠', '哑光平纹', '针织弹力', '轻薄透视', '镂空花型', '绒感厚实', '硬挺结构', '亮片闪光'] },
  motif: { label: '图案', values: ['纯色', '大花卉', '小碎花', '暗纹提花', '条纹', '波点', '格纹', '动物纹', '几何', '手绘晕染', '拼接撞色', '扎染', '佩斯利', '字母logo'] },
  color_family: { label: '主色', values: ['黑', '白', '米杏', '棕卡其', '红', '粉', '橙', '黄', '绿', '蓝', '紫', '灰', '多色', '金属'] },
  color_saturation: { label: '饱和度', values: ['低饱和', '中饱和', '高饱和'] },
  color_value: { label: '明度', values: ['浅', '中', '深'] },
  collar: { label: '领口', values: ['V领', '圆领', '方领', '挂脖', '衬衫领', '心形领', '细吊带', '一字领', '抹胸', '半高领', 'U领', '高领', '翻领', '背心无领', '娃娃领'] },
  sleeve_length: { label: '袖长', values: ['无袖', '短袖', '五分袖', '七分袖', '长袖'] },
  sleeve_shape: { label: '袖型', values: ['无', '蓬起袖', '合身', '飞飞袖', '喇叭袖', '落肩'] },
};

// 风格三把尺子（步骤 3 风格格用），和属性标签
export const RULERS = {
  line: { label: '线条', values: ['柔', '直'] },
  decoration: { label: '装饰', values: ['简', '繁'] },
  era: { label: '时间感', values: ['经典', '潮流'] },
};
export const EXTRA = {
  fit: { label: '合身度', values: ['宽松', '合身', '贴身'] },
  skin: { label: '露肤度', values: ['低', '中', '高'] },
  season: { label: '季节感', values: ['春夏', '秋冬', '四季'] },
  body: { label: '主图模特身材', values: ['标准', '大码', '孕期'] },
};

// 签名工艺词：标题里出现这些词说明款上有可识别的设计点
export const SIGNATURE_WORDS = ['lace', 'floral', 'flower', 'sequin', 'glitter', 'sparkle', 'puff', 'bow', 'ribbon', 'crochet', 'embroider', 'eyelet', 'ruffle', 'smocked', 'smocking', 'tiered', 'shirred', 'rosette', 'pearl', 'tulle', 'corset', 'bubble', 'balloon', 'fringe', 'tassel', 'patchwork', 'jacquard'];
// 硬反信号：不是我们要的品类或款
export const HARD_NEGATIVE = ['athletic', 'tennis', 'golf', 'sport', 'workout', 'hoodie', 'sweatshirt', 'sweater dress', 'cardigan', 'bolero', 'shrug', 'jumpsuit', 'romper', 'two piece', '2 piece', 'two-piece', 'pajama', 'nightgown', 'costume', 'cosplay'];

const RULES = [
  ['garment_type', '衬衫裙', /\bshirt ?dress\b|button[- ]down dress/i],
  ['garment_type', '背带裙', /\boverall dress|pinafore|suspender (?:dress|skirt)/i],
  ['garment_type', '连体裤', /\bjumpsuit|romper|playsuit/i],
  ['garment_type', '套装', /two[- ]piece|2[- ]piece|\bset\b|co-?ord/i],
  ['length', '大腿中', /\bmini\b|short dress/i],
  ['length', '小腿中', /\bmidi\b|tea[- ]length/i],
  ['length', '及踝', /\bmaxi\b|floor[- ]length|\bgown\b|ankle[- ]length|long dress/i],
  ['length', '及膝', /knee[- ]length/i],
  ['dress_shape', '贴身包住', /bodycon|body con|pencil dress|sheath|fitted/i],
  ['dress_shape', '收腰扩摆', /a[- ]line|fit (?:and|&) flare|skater|swing dress|flowy|babydoll|tiered/i],
  ['dress_shape', '直落不扩', /\bshift\b|straight dress|column/i],
  ['texture', '亮片闪光', /sequin|glitter|sparkl|metallic|rhinestone/i],
  ['texture', '镂空花型', /\blace\b|crochet|eyelet|cut ?work|openwork/i],
  ['texture', '光泽垂坠', /satin|silk|silky|charmeuse/i],
  ['texture', '针织弹力', /\bknit|ribbed|sweater|jersey/i],
  ['texture', '轻薄透视', /chiffon|mesh|sheer|tulle|organza|voile/i],
  ['texture', '绒感厚实', /velvet|corduroy|fleece|wool/i],
  ['texture', '哑光平纹', /linen|cotton|poplin|denim|chambray/i],
  ['motif', '小碎花', /ditsy|ditzy|small floral|tiny floral|calico/i],
  ['motif', '大花卉', /floral|flower print|botanical|rose print/i],
  ['motif', '条纹', /stripe|striped|pinstripe/i],
  ['motif', '波点', /polka|dot print|dotted/i],
  ['motif', '格纹', /plaid|gingham|check(?:ed|ered)?\b|tartan/i],
  ['motif', '动物纹', /leopard|zebra|snake|cheetah|animal print|cow print/i],
  ['motif', '佩斯利', /paisley/i],
  ['motif', '扎染', /tie[- ]?dye/i],
  ['motif', '几何', /geometric|abstract print/i],
  ['motif', '纯色', /\bsolid\b|plain\b/i],
  ['collar', 'V领', /v[- ]?neck|deep v|wrap dress|surplice/i],
  ['collar', '方领', /square neck/i],
  ['collar', '挂脖', /halter/i],
  ['collar', '一字领', /off[- ]the[- ]shoulder|off shoulder|boat neck|bardot/i],
  ['collar', '心形领', /sweetheart/i],
  ['collar', '抹胸', /strapless|tube dress|bandeau/i],
  ['collar', '细吊带', /spaghetti strap|\bcami\b|slip dress|strappy/i],
  ['collar', '半高领', /mock neck/i],
  ['collar', '高领', /turtleneck|high neck/i],
  ['collar', '衬衫领', /collared|shirt collar|button[- ]down/i],
  ['collar', '圆领', /crew neck|round neck|scoop neck/i],
  ['sleeve_length', '无袖', /sleeveless|tank dress|strapless|spaghetti strap|halter/i],
  ['sleeve_length', '长袖', /long[- ]sleeve/i],
  ['sleeve_length', '短袖', /short[- ]sleeve|cap sleeve/i],
  ['sleeve_length', '七分袖', /3\/4 sleeve|three[- ]quarter/i],
  ['sleeve_length', '五分袖', /half sleeve|elbow sleeve/i],
  ['sleeve_shape', '蓬起袖', /puff(?:ed)? sleeve|balloon sleeve|bubble sleeve|lantern sleeve/i],
  ['sleeve_shape', '飞飞袖', /flutter sleeve|ruffle sleeve|angel sleeve/i],
  ['sleeve_shape', '喇叭袖', /bell sleeve|flare sleeve|trumpet sleeve/i],
  ['sleeve_shape', '落肩', /drop shoulder/i],
];

const COLOR_WORDS = [
  ['黑', /\bblack\b/i], ['白', /\bwhite|ivory\b/i], ['米杏', /\bbeige|cream|apricot|nude|oatmeal\b/i], ['棕卡其', /\bbrown|khaki|tan|camel|coffee|chocolate\b/i],
  ['红', /\bred|burgundy|wine|maroon\b/i], ['粉', /\bpink|blush|rose\b/i], ['橙', /\borange|rust|coral\b/i], ['黄', /\byellow|mustard\b/i],
  ['绿', /\bgreen|sage|olive|emerald\b/i], ['蓝', /\bblue|navy|denim\b/i], ['紫', /\bpurple|lavender|lilac\b/i], ['灰', /\bgr[ae]y\b/i],
];

/** 标题/描述关键词打标。返回 { axes: {axis: {value, conf, source}}, signatureWords, negativeWords }。 */
export function tagFromText(title = '', description = '') {
  const text = `${title} ${description}`;
  const axes = {};
  for (const [axis, value, pattern] of RULES) {
    if (axes[axis]) continue;
    if (pattern.test(text)) axes[axis] = { value, conf: 0.6, source: 'text' };
  }
  if (axes.sleeve_length?.value === '无袖' && !axes.sleeve_shape) axes.sleeve_shape = { value: '无', conf: 0.6, source: 'text' };
  if (!axes.garment_type && /\bdress\b|连衣裙/i.test(text)) axes.garment_type = { value: '连衣裙', conf: 0.5, source: 'text' };
  for (const [value, pattern] of COLOR_WORDS) if (pattern.test(title)) { axes.color_family = { value, conf: 0.4, source: 'text' }; break; }
  const lower = text.toLowerCase();
  const signatureWords = SIGNATURE_WORDS.filter((w) => lower.includes(w));
  const negativeWords = HARD_NEGATIVE.filter((w) => lower.includes(w));
  return { axes, signatureWords, negativeWords };
}

/** 视觉大模型打标的提示词。只允许词表里的值。 */
export function visionPrompt({ title = '', extraAxes = true } = {}) {
  const enumText = Object.entries(AXES).map(([k, a]) => `- ${k}（${a.label}）：${a.values.join(' / ')}`).join('\n');
  const rulers = Object.entries({ ...RULERS, ...(extraAxes ? EXTRA : {}) }).map(([k, a]) => `- ${k}（${a.label}）：${a.values.join(' / ')}`).join('\n');
  return `你是服装视觉打标员。看商品主图（只看主体那件衣服），按下面的词表给每个轴选一个值，不要自造词。
商品标题（只作参考，以图为准）：${String(title).slice(0, 200)}

视觉轴：
${enumText}

风格尺子与属性：
${rulers}

另外：
- decorations：主体上能看见的装饰工艺，英文小写，从 lace, embroidery, ruffle, bow, smocking, tiered, fringe, sequin, cutout, buttons, belt, pleats, ruching, puff 里选（可多个，没有就空数组）
- selling_point_3s：3 秒内能不能看出这件衣服的卖点（true/false）
- conf：每个视觉轴的把握 0–1

只返回 JSON：
{"axes":{"length":{"value":"大腿中","conf":0.9}, ...},"rulers":{"line":"柔","decoration":"繁","era":"经典"},"fit":"合身","skin":"中","season":"春夏","body":"标准","decorations":["lace"],"selling_point_3s":true}`;
}

function normalizeValue(axis, value) {
  const vocab = (AXES[axis] || RULERS[axis] || EXTRA[axis])?.values || [];
  const v = String(value ?? '').trim();
  if (vocab.includes(v)) return v;
  if (axis === 'sleeve_shape' && (!v || /无|none/i.test(v))) return '无';
  return '';
}

/** 解析视觉模型返回，丢掉词表外的值。 */
export function parseVisionTags(json) {
  const out = { axes: {}, rulers: {}, extra: {}, decorations: [], sellingPoint3s: null };
  if (!json || typeof json !== 'object') return out;
  for (const axis of Object.keys(AXES)) {
    const raw = json.axes?.[axis];
    const value = normalizeValue(axis, typeof raw === 'object' ? raw?.value : raw);
    if (value) out.axes[axis] = { value, conf: Math.max(0, Math.min(1, Number(raw?.conf ?? 0.7) || 0.7)), source: 'vision' };
  }
  for (const k of Object.keys(RULERS)) { const v = normalizeValue(k, json.rulers?.[k]); if (v) out.rulers[k] = v; }
  for (const k of Object.keys(EXTRA)) { const v = normalizeValue(k, json[k]); if (v) out.extra[k] = v; }
  out.decorations = Array.isArray(json.decorations) ? json.decorations.map((d) => String(d).toLowerCase().trim()).filter(Boolean).slice(0, 10) : [];
  out.sellingPoint3s = typeof json.selling_point_3s === 'boolean' ? json.selling_point_3s : null;
  return out;
}

/**
 * 合并关键词结果和看图结果。看图优先；两边都有且不一致的轴记进 review。
 * 返回存进数据库的 tags 对象。
 */
export function mergeTags(text, vision = null, previous = {}) {
  const axes = { ...(previous.axes || {}) };
  const review = [];
  for (const axis of Object.keys(AXES)) {
    const t = text?.axes?.[axis];
    const v = vision?.axes?.[axis];
    if (v && t) {
      if (v.value === t.value) axes[axis] = { value: v.value, conf: Math.max(v.conf, 0.9), source: 'both' };
      else { axes[axis] = { ...v, alt: t.value }; review.push(axis); }
    } else if (v) axes[axis] = v;
    else if (t && !(axes[axis]?.source === 'vision' || axes[axis]?.source === 'manual')) axes[axis] = t;
  }
  return {
    axes,
    rulers: { ...(previous.rulers || {}), ...(vision?.rulers || {}) },
    extra: { ...(previous.extra || {}), ...(vision?.extra || {}) },
    decorations: vision?.decorations?.length ? vision.decorations : (previous.decorations || []),
    sellingPoint3s: vision?.sellingPoint3s ?? previous.sellingPoint3s ?? null,
    signatureWords: text?.signatureWords || previous.signatureWords || [],
    negativeWords: text?.negativeWords || previous.negativeWords || [],
    review,
    vision: Boolean(vision) || Boolean(previous.vision),
  };
}

/** 扁平取值：tags → { axis: value }。 */
export function flatAxes(tags = {}) {
  return Object.fromEntries(Object.entries(tags.axes || {}).map(([k, v]) => [k, v?.value ?? v]).filter(([, v]) => v));
}

/** 哪些款需要花钱看图：没看过图，且关键词定不下 3 个以上核心轴。 */
export function needsVision(tags = {}, { force = false } = {}) {
  if (force) return true;
  if (tags.vision) return false;
  const core = ['length', 'dress_shape', 'texture', 'motif', 'collar', 'sleeve_length'];
  const known = core.filter((a) => tags.axes?.[a]?.value).length;
  return known < core.length;
}

/** 花费预估：每张图约 tokensPerImage 输入，每款输出约 350。 */
export function estimateVisionCost(count, { imagesPerItem = 1, tokensPerImage = 1100, promptTokens = 700, outputTokens = 350, priceIn = 0.8, priceOut = 8 } = {}) {
  const input = count * (promptTokens + imagesPerItem * tokensPerImage);
  const output = count * outputTokens;
  return { items: count, inputTokens: input, outputTokens: output, yuan: Math.round(((input * priceIn + output * priceOut) / 1e6) * 100) / 100 };
}
