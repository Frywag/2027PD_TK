// 打标方案 v2：本地大模型输出慢（20–30 token/秒），时间主要花在“模型往外吐字”上，所以按下面的顺序省：
//  1) 先用标题/描述关键词打一遍（免费、秒出）。品类、裙长、袖长、面料这 4 个轴标题写得准、图上反而难判（面料看不出、下摆常被裁掉），
//     文字有就直接用，不再问模型；其余轴（颜色、图案、领口、裙型、袖型、风格尺子…）以图为准，一律看图。
//  2) 看图时一次把图和文字都给模型：图 + 标题 + 描述 + “文字已判断的轴”，只让它输出还没定的键。
//     输出用短键 + 词表原词的一行 JSON（约 60–120 token，旧版每款约 350 token），不要每轴的把握分，拿不准的键放进 u。
//  3) 两边都有且不一致：文字可信的轴听文字，其余听图；都记“待复核”。有争议（不一致或拿不准 ≥2 个）的款，
//     第二轮只就争议的轴用更大的图（必要时加第二张图）再问一次，输出只有几个键。
//  4) 同一张图按“图片内容”缓存（TikTok 图片链接带签名、每次导出都变，按链接缓存会白跑），换项目、重跑都不重复看图。
//  5) 品牌商品按品牌轮流看图，每个品牌看到分布稳定就停（自适应抽样），品牌画像要的是分布，不必每款都看。
//  6) 跑之前估时间（本地模型不花钱，估的是分钟），跑的时候按实测速度更新剩余时间；可以给时间上限，到点停、下次接着跑。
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
  // 不认单独的 check：TikTok 标题常带“Check Size Chart”
  ['motif', '格纹', /plaid|gingham|\bcheck(?:ed|ered)\b|checkerboard|tartan/i],
  ['motif', '动物纹', /leopard|zebra|snake|cheetah|animal print|cow print/i],
  ['motif', '佩斯利', /paisley/i],
  ['motif', '扎染', /tie[- ]?dye/i],
  ['motif', '几何', /geometric|abstract print/i],
  ['motif', '纯色', /\b(?:solid|plain)\b/i],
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

// 整词匹配（\b 要包住整组，不然 tan 会命中 Elastane、sage 会命中 message）
const COLOR_WORDS = [
  ['黑', /\bblack\b/i], ['白', /\b(?:white|ivory)\b/i], ['米杏', /\b(?:beige|cream|apricot|nude|oatmeal)\b/i], ['棕卡其', /\b(?:brown|khaki|tan|camel|coffee|chocolate)\b/i],
  ['红', /\b(?:red|burgundy|wine|maroon)\b/i], ['粉', /\b(?:pink|blush|rose)\b/i], ['橙', /\b(?:orange|rust|coral)\b/i], ['黄', /\b(?:yellow|mustard)\b/i],
  ['绿', /\b(?:green|sage|olive|emerald)\b/i], ['蓝', /\b(?:blue|navy|denim)\b/i], ['紫', /\b(?:purple|lavender|lilac)\b/i], ['灰', /\bgr[ae]y\b/i],
];

/** 标题/描述关键词打标。返回 { axes: {axis: {value, conf, source}}, signatureWords, negativeWords }。 */
export function tagFromText(title = '', description = '') {
  const text = `${title} ${description}`;
  const axes = {};
  for (const [axis, value, pattern] of RULES) {
    if (axes[axis]) continue;
    const hit = text.match(pattern);
    if (hit) axes[axis] = { value, conf: 0.6, source: 'text', hit: hit[0].trim().toLowerCase() };
  }
  if (axes.sleeve_length?.value === '无袖' && !axes.sleeve_shape) axes.sleeve_shape = { value: '无', conf: 0.6, source: 'text' };
  if (!axes.garment_type && /\bdress\b|连衣裙/i.test(text)) axes.garment_type = { value: '连衣裙', conf: 0.5, source: 'text' };
  for (const [value, pattern] of COLOR_WORDS) { const hit = String(title).match(pattern); if (hit) { axes.color_family = { value, conf: 0.4, source: 'text', hit: hit[0].toLowerCase() }; break; } }
  const lower = text.toLowerCase();
  const signatureWords = SIGNATURE_WORDS.filter((w) => lower.includes(w));
  const negativeWords = HARD_NEGATIVE.filter((w) => lower.includes(w));
  return { axes, signatureWords, negativeWords };
}

// ---------- v2：短键、只问没定的键 ----------
export const DECORATIONS = ['lace', 'embroidery', 'ruffle', 'bow', 'smocking', 'tiered', 'fringe', 'sequin', 'cutout', 'buttons', 'belt', 'pleats', 'ruching', 'puff'];
/** 短键 → [组, 轴]。组：axes / rulers / extra。 */
export const KEYS = {
  g: ['axes', 'garment_type'], l: ['axes', 'length'], s: ['axes', 'dress_shape'], t: ['axes', 'texture'], m: ['axes', 'motif'],
  c: ['axes', 'color_family'], cs: ['axes', 'color_saturation'], cv: ['axes', 'color_value'], n: ['axes', 'collar'],
  sl: ['axes', 'sleeve_length'], sh: ['axes', 'sleeve_shape'],
  ln: ['rulers', 'line'], dc: ['rulers', 'decoration'], er: ['rulers', 'era'],
  fit: ['extra', 'fit'], skin: ['extra', 'skin'], ss: ['extra', 'season'], bd: ['extra', 'body'],
};
const KEY_OF = Object.fromEntries(Object.entries(KEYS).map(([k, [, axis]]) => [axis, k]));
const vocabOf = (axis) => (AXES[axis] || RULERS[axis] || EXTRA[axis])?.values || [];
const labelOf = (axis) => (AXES[axis] || RULERS[axis] || EXTRA[axis])?.label || axis;
/** 标题写得准、图上难判的轴：文字有就不问模型；两边冲突时听文字。 */
export const TEXT_TRUSTED = ['garment_type', 'length', 'texture', 'sleeve_length'];
/** 复核和收敛判断看的核心轴。 */
export const CORE_AXES = ['length', 'dress_shape', 'texture', 'motif', 'color_family', 'collar', 'sleeve_length', 'sleeve_shape'];
export const TAG_PROMPT_VERSION = 2;

/** 这一款要让模型输出哪些短键：文字可信且已判断的轴不问，其余都问；d / sp / u 总是要。 */
export function planFields(text = {}, { all = false } = {}) {
  const keys = Object.entries(KEYS).filter(([, [group, axis]]) => all || !(group === 'axes' && TEXT_TRUSTED.includes(axis) && text.axes?.[axis]?.value)).map(([k]) => k);
  return [...keys, 'd', 'sp', 'u'];
}

/** 系统提示词：每款都一样，放在最前面，本地模型可以复用这段的计算缓存。 */
export function visionSystemPrompt() {
  const lines = Object.entries(KEYS).map(([k, [, axis]]) => `${k} ${labelOf(axis)}：${vocabOf(axis).join('/')}`);
  return `你是服装电商的视觉打标员。每次给你商品图和它的标题、描述，按词表给“要输出的键”选值。
规则：
1. 先看图再判断，只看主体那件衣服；标题和描述只用来补图上看不清的地方（面料、被裁掉的下摆、背面），图和标题不一致时以图为准。
2. 只能用词表里的原词，不自造词；看不准就选最接近的，并把这个键写进 u。
3. 只输出一行 JSON，只含要输出的键，不解释、不换行、不加代码块。
词表（键 名称：取值）：
${lines.join('\n')}
d 装饰工艺（数组，可空）：${DECORATIONS.join('/')}
sp 3 秒内能否看出卖点：true/false
u 拿不准的键（数组，通常为空）
示例：{"s":"收腰扩摆","m":"小碎花","c":"粉","n":"V领","d":["ruffle"],"sp":true,"u":[]}`;
}

/** 每款的用户消息文字：标题、描述、文字已判断的轴、这次要输出的键。 */
export function visionUserText({ title = '', description = '', text = {}, fields = planFields(text), recheck = null } = {}) {
  // 只告诉模型“不用它判断”的轴（文字可信、这次没问的）。要它看图判断的轴不给文字答案，免得它照抄标题——
  // 两边各判各的，冲突才查得出来（探针用纯色测试图时，模型把标题里的 floral / V neck 原样抄成了 大花卉 / V领）。
  const known = Object.entries(text.axes || {}).filter(([axis, a]) => a?.value && KEY_OF[axis] && !fields.includes(KEY_OF[axis])).map(([axis, a]) => `${labelOf(axis)}=${a.value}${a.hit ? `（${a.hit}）` : ''}`);
  const parts = [`标题：${String(title).replace(/\s+/g, ' ').slice(0, 200)}`];
  const desc = String(description || '').replace(/\s+/g, ' ').trim();
  if (desc) parts.push(`描述：${desc.slice(0, 300)}`);
  if (recheck) {
    parts.push(`复核：上一轮这几个轴有争议，请放大看图后重新判断——${recheck.map((r) => `${r.key} ${labelOf(r.axis)}（${r.note}）`).join('；')}`);
    parts.push(`要输出的键：${recheck.map((r) => r.key).join(',')},u`);
  } else {
    if (known.length) parts.push(`标题已确定（不用输出）：${known.join('；')}`);
    parts.push(`要输出的键：${fields.join(',')}`);
  }
  return parts.join('\n');
}

/** 给支持 json_schema 的接口用：取值限定在词表里（LM Studio 用语法约束采样，输出一定合法）。 */
export function visionSchema(fields = planFields()) {
  const properties = {};
  for (const k of fields) {
    if (KEYS[k]) properties[k] = { type: 'string', enum: vocabOf(KEYS[k][1]) };
    else if (k === 'd') properties.d = { type: 'array', items: { type: 'string', enum: DECORATIONS }, maxItems: 6 };
    else if (k === 'sp') properties.sp = { type: 'boolean' };
    else if (k === 'u') properties.u = { type: 'array', items: { type: 'string', enum: Object.keys(KEYS) }, maxItems: 8 };
  }
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false };
}

/** 旧版提示词（长 JSON，带每轴把握分）。云端模型想要更细的输出时还能用。 */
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
- decorations：主体上能看见的装饰工艺，英文小写，从 ${DECORATIONS.join(', ')} 里选（可多个，没有就空数组）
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

/**
 * 解析视觉模型返回，丢掉词表外的值。认两种格式：v2 短键（{"s":"收腰扩摆",…,"u":["n"]}）和旧版长格式（{"axes":{…},"rulers":{…}}）。
 * 返回 { axes, rulers, extra, decorations, sellingPoint3s, unsure, keys }，keys 是模型实际给了值的短键。
 */
export function parseVisionTags(json) {
  const out = { axes: {}, rulers: {}, extra: {}, decorations: [], sellingPoint3s: null, unsure: [], keys: [] };
  if (!json || typeof json !== 'object') return out;
  const unsureKeys = new Set((Array.isArray(json.u) ? json.u : []).map((k) => String(k).trim()));
  for (const [k, [group, axis]] of Object.entries(KEYS)) {
    if (!(k in json)) continue;
    const value = normalizeValue(axis, json[k]);
    if (!value) continue;
    const unsure = unsureKeys.has(k) || unsureKeys.has(axis);
    if (group === 'axes') out.axes[axis] = { value, conf: unsure ? 0.45 : 0.8, source: 'vision' };
    else out[group][axis] = value;
    if (unsure) out.unsure.push(axis);
    out.keys.push(k);
  }
  // 旧版长格式
  for (const axis of Object.keys(AXES)) {
    const raw = json.axes?.[axis];
    if (raw == null || out.axes[axis]) continue;
    const value = normalizeValue(axis, typeof raw === 'object' ? raw?.value : raw);
    if (value) { out.axes[axis] = { value, conf: Math.max(0, Math.min(1, Number(raw?.conf ?? 0.7) || 0.7)), source: 'vision' }; out.keys.push(KEY_OF[axis]); }
  }
  for (const k of Object.keys(RULERS)) { const v = normalizeValue(k, json.rulers?.[k]); if (v && !out.rulers[k]) { out.rulers[k] = v; out.keys.push(KEY_OF[k]); } }
  for (const k of Object.keys(EXTRA)) { const v = normalizeValue(k, json[k]); if (v && !out.extra[k]) { out.extra[k] = v; out.keys.push(KEY_OF[k]); } }
  const decorations = Array.isArray(json.d) ? json.d : (Array.isArray(json.decorations) ? json.decorations : []);
  out.decorations = [...new Set(decorations.map((d) => String(d).toLowerCase().trim()).filter(Boolean))].slice(0, 10);
  const sp = typeof json.sp === 'boolean' ? json.sp : json.selling_point_3s;
  out.sellingPoint3s = typeof sp === 'boolean' ? sp : null;
  return out;
}

/**
 * 合并关键词结果和看图结果。两边一致 → 高把握；不一致 → 文字可信的轴（或模型自己说拿不准的轴）听文字，其余听图，都记进 review。
 * recheck 是复核轮的结果：只覆盖它给了值的轴，并把这些轴从 review 里拿掉。
 * 返回存进数据库的 tags 对象。
 */
export function mergeTags(text, vision = null, previous = {}, recheck = null) {
  const axes = { ...(previous.axes || {}) };
  let review = vision ? [] : [...(previous.review || [])];
  for (const axis of Object.keys(AXES)) {
    const t = text?.axes?.[axis];
    const v = vision?.axes?.[axis];
    if (v && t) {
      if (v.value === t.value) axes[axis] = { value: v.value, conf: 0.95, source: 'both' };
      else {
        const textWins = TEXT_TRUSTED.includes(axis) || (vision.unsure || []).includes(axis);
        axes[axis] = textWins ? { ...t, alt: v.value } : { ...v, alt: t.value };
        review.push(axis);
      }
    } else if (v) axes[axis] = v;
    else if (t && !['vision', 'both', 'manual', 'recheck'].includes(axes[axis]?.source)) axes[axis] = t;
  }
  if (recheck) {
    for (const [axis, r] of Object.entries(recheck.axes || {})) {
      const before = axes[axis];
      axes[axis] = { value: r.value, conf: (recheck.unsure || []).includes(axis) ? 0.6 : 0.9, source: 'recheck', ...(before && before.value !== r.value ? { alt: before.value } : {}) };
      if (!(recheck.unsure || []).includes(axis)) review = review.filter((a) => a !== axis);
    }
  }
  const unsure = vision ? (vision.unsure || []).filter((a) => AXES[a] && axes[a]?.source === 'vision') : (previous.unsure || []);
  return {
    axes,
    rulers: { ...(previous.rulers || {}), ...(vision?.rulers || {}) },
    extra: { ...(previous.extra || {}), ...(vision?.extra || {}) },
    decorations: vision?.decorations?.length ? vision.decorations : (previous.decorations || []),
    sellingPoint3s: vision?.sellingPoint3s ?? previous.sellingPoint3s ?? null,
    signatureWords: text?.signatureWords || previous.signatureWords || [],
    negativeWords: text?.negativeWords || previous.negativeWords || [],
    review: [...new Set(review)],
    unsure: recheck ? unsure.filter((a) => !recheck.axes?.[a]) : unsure,
    vision: Boolean(vision) || Boolean(previous.vision),
    ...(recheck || previous.rechecked ? { rechecked: true } : {}),
  };
}

/**
 * 第一轮看完后要不要复核、复核哪些轴：核心轴上文字和图不一致，或模型自己拿不准的核心轴 ≥2 个。
 * 返回 [{ key, axis, note }]，没有就是空数组。
 */
export function recheckPlan(tags = {}) {
  if (tags.rechecked) return [];
  const disputed = (tags.review || []).filter((a) => CORE_AXES.includes(a));
  const unsure = (tags.unsure || []).filter((a) => CORE_AXES.includes(a) && !disputed.includes(a));
  if (!disputed.length && unsure.length < 2) return [];
  return [...disputed, ...unsure].map((axis) => {
    const a = tags.axes?.[axis] || {};
    const note = disputed.includes(axis) ? `图判 ${a.source === 'text' ? a.alt : a.value}，文字说 ${a.source === 'text' ? a.value : a.alt}` : `初判 ${a.value || '无'}，拿不准`;
    return { key: KEY_OF[axis], axis, note };
  });
}

/** 扁平取值：tags → { axis: value }。 */
export function flatAxes(tags = {}) {
  return Object.fromEntries(Object.entries(tags.axes || {}).map(([k, v]) => [k, v?.value ?? v]).filter(([, v]) => v));
}

/** 哪些款要看图：还没看过图的都要（风格尺子、季节、3 秒卖点只能看图得到）；force 时全部重看。 */
export function needsVision(tags = {}, { force = false } = {}) {
  return force || !tags.vision;
}

/**
 * 品牌商品的自适应抽样：每个品牌按顺序看图，每看 every 款比一次核心轴的分布，
 * 和上一个检查点相比各轴分布变化（总变差距离）都小于 threshold，且至少看了 min 款，就认为分布稳定、这个品牌不再看。
 */
export function createConvergence({ axes = CORE_AXES, min = 24, every = 8, threshold = 0.08 } = {}) {
  const groups = new Map();
  const dist = (counts, n) => Object.fromEntries([...counts].map(([v, c]) => [v, c / n]));
  const tv = (p, q) => { const keys = new Set([...Object.keys(p), ...Object.keys(q)]); let s = 0; for (const k of keys) s += Math.abs((p[k] || 0) - (q[k] || 0)); return s / 2; };
  return {
    add(group, tags) {
      const g = groups.get(group) || { n: 0, counts: Object.fromEntries(axes.map((a) => [a, new Map()])), snapshot: null, converged: false, shift: null };
      groups.set(group, g);
      if (g.converged) return true;
      g.n += 1;
      for (const a of axes) { const v = tags?.axes?.[a]?.value || '（空）'; g.counts[a].set(v, (g.counts[a].get(v) || 0) + 1); }
      if (g.n % every === 0) {
        const now = Object.fromEntries(axes.map((a) => [a, dist(g.counts[a], g.n)]));
        if (g.snapshot) {
          g.shift = Math.max(...axes.map((a) => tv(now[a], g.snapshot[a])));
          if (g.n >= min && g.shift < threshold) g.converged = true;
        }
        g.snapshot = now;
      }
      return g.converged;
    },
    converged: (group) => Boolean(groups.get(group)?.converged),
    info: (group) => { const g = groups.get(group); return g ? { n: g.n, converged: g.converged, shift: g.shift == null ? null : Math.round(g.shift * 1000) / 1000 } : { n: 0, converged: false, shift: null }; },
  };
}

/** 按组轮流排队（品牌 A 第 1 款、品牌 B 第 1 款……），组内保持原顺序。 */
export function interleave(items, groupOf) {
  const queues = new Map();
  for (const item of items) { const g = groupOf(item); if (!queues.has(g)) queues.set(g, []); queues.get(g).push(item); }
  const out = [];
  for (let i = 0; out.length < items.length; i++) for (const q of queues.values()) if (i < q.length) out.push(q[i]);
  return out;
}

/** 花费预估（云端按 token 计费）：v2 每款输出约 120 token、输入约 900（系统提示词可缓存）+ 图。 */
export function estimateVisionCost(count, { imagesPerItem = 1, tokensPerImage = 600, promptTokens = 900, outputTokens = 120, priceIn = 0.8, priceOut = 8 } = {}) {
  const input = count * (promptTokens + imagesPerItem * tokensPerImage);
  const output = count * outputTokens;
  return { items: count, inputTokens: input, outputTokens: output, yuan: Math.round(((input * priceIn + output * priceOut) / 1e6) * 100) / 100 };
}

/** 时间预估（本地模型不花钱，看的是时间）：secondsPerItem 用上次实测的单款耗时，并发按实际能同时跑几路算。 */
export function estimateVisionMinutes(count, { secondsPerItem = 6, concurrency = 1, speedup = null } = {}) {
  // 本地模型多路并发时总吞吐不是线性增长，按 1 + 0.6×(路数−1) 估
  const factor = speedup ?? (1 + 0.6 * (Math.max(1, concurrency) - 1));
  return Math.max(0, Math.round(((count * secondsPerItem) / factor / 60) * 10) / 10);
}
