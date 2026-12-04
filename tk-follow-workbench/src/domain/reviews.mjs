// TK 评论（Echotik 详情页「评论列表」首页，低星优先、每页 50 条）→ 漏斗和产品档案用的评论统计。
// 痛点词表：英文为主（美国站评论），也认中文。一条评论可以命中多个痛点。

export const PAIN_TAGS = [
  { tag: '尺码偏小', patterns: [/runs?\s+(?:very\s+|really\s+|super\s+)?small/i, /too\s+(?:small|tight)/i, /size\s+up/i, /smaller\s+than\s+(?:expected|normal|usual)/i, /\btight\b/i, /偏小|太小|小了|太紧|偏紧/] },
  { tag: '尺码偏大', patterns: [/runs?\s+(?:very\s+|really\s+|super\s+)?(?:large|big)/i, /too\s+(?:big|large|loose|baggy)/i, /size\s+down/i, /bigger\s+than\s+(?:expected|normal|usual)/i, /\b(?:huge|baggy|oversized)\b/i, /偏大|太大|大了|太松|偏松/] },
  { tag: '胸部/胸围', patterns: [/\b(?:chest|bust|boobs?|cleavage|cups?|bra|padding|pads?)\b/i, /胸/] },
  { tag: '面料薄/透', patterns: [/\b(?:thin|sheer|flimsy|transparent)\b/i, /see[\s-]?through/i, /cheap\s+(?:material|fabric)/i, /面料薄|太薄|很薄|透光|透明|透肉|(?:很|太)透(?!气)/] },
  { tag: '做工/线头/破洞', patterns: [/poor(?:ly)?\s+(?:quality|made)/i, /cheaply\s+made/i, /\b(?:stitch(?:ing|es)?|seams?|threads?|holes?|ripped|rip|torn|tore|unravel(?:ed|ing)?)\b/i, /fell\s+apart|falling\s+apart|came\s+apart/i, /做工|线头|破洞|开线|脱线|开裂/] },
  { tag: '色差/与图不符', patterns: [/not\s+(?:as|like\s+(?:the\s+)?)(?:pictured|shown|picture|photo|advertised|described)/i, /(?:look|looks|looked)\s+nothing\s+like/i, /(?:colou?r|color)\s+(?:is\s+|was\s+)?(?:different|off|not\s+the\s+same)/i, /different\s+(?:from|than)\s+(?:the\s+)?(?:picture|photo|pic|image)/i, /\bmisleading\b/i, /色差|与图不符|和图不一样|跟图片不一样|不符/] },
  { tag: '长度', patterns: [/too\s+(?:short|long)/i, /\blength\b/i, /shorter\s+than|longer\s+than/i, /太短|太长|长度/] },
  { tag: '起球', patterns: [/\bpill(?:s|ed|ing)?\b/i, /\bfuzz(?:y|ing)?\b/i, /起球/] },
  { tag: '异味', patterns: [/\b(?:smells?|smelled|smelly|odou?r|stinks?|chemical)\b/i, /异味|味道|臭/] },
  { tag: '掉色', patterns: [/\b(?:fad(?:e|ed|es|ing)|bleed(?:s|ing)?|bled)\b/i, /掉色|褪色|染色/] },
  { tag: '面料扎/痒', patterns: [/\b(?:itchy|itches|scratchy|rough)\b/i, /扎人|扎皮肤|刺挠|发痒|很痒/] },
  { tag: '肩带/拉链', patterns: [/\b(?:straps?|zipper|zip)\b/i, /肩带|拉链/] },
];

/** 一段评论文字命中的痛点。 */
export function painTagsFor(text = '') {
  const s = String(text || '');
  if (!s.trim()) return [];
  return PAIN_TAGS.filter((t) => t.patterns.some((re) => re.test(s))).map((t) => t.tag);
}

const shortText = (s, n = 160) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

/**
 * 评论首页 → reviewStats（漏斗第 4 轮“能改更好”用 total / bad / painTags）。
 * rows: [{ rating, text, sku }]，按页面顺序（低星优先）。total: 详情页「评论数」（全部评论）。
 * bad = 首页里 1–2 星的条数。首页出现了 ≥3 星、或者首页就是最后一页（不满 50 条）时它是准确数；
 * 否则（50 条全是 1–2 星）只是下限，badExact=false。
 */
export function reviewStats(rows = [], { total = null, pageSize = 50, capturedAt = '' } = {}) {
  const valid = rows.filter((r) => Number.isFinite(Number(r.rating)));
  const low = valid.filter((r) => Number(r.rating) <= 2);
  const badExact = valid.some((r) => Number(r.rating) >= 3) || valid.length < pageSize;
  const counts = {};
  for (const r of low) for (const tag of painTagsFor(r.text)) counts[tag] = (counts[tag] || 0) + 1;
  const painTags = Object.entries(counts).sort((a, b) => b[1] - a[1] || PAIN_TAGS.findIndex((t) => t.tag === a[0]) - PAIN_TAGS.findIndex((t) => t.tag === b[0])).map(([tag]) => tag);
  const avg = valid.length ? Math.round((valid.reduce((a, r) => a + Number(r.rating), 0) / valid.length) * 100) / 100 : null;
  const out = {
    bad: low.length,
    badExact,
    painTags,
    painCounts: counts,
    avgRating: avg,
    lowStarSamples: low.filter((r) => String(r.text || '').trim()).slice(0, 5).map((r) => shortText(r.text)),
    sampleSize: valid.length,
    skuSizes: sizesFromSkus(rows.map((r) => r.sku)),
    source: 'echotik-ui',
    scope: `评论列表首页，低星优先，每页 ${pageSize} 条`,
    ...(capturedAt ? { capturedAt } : {}),
  };
  if (total != null && Number.isFinite(Number(total))) out.total = Math.max(Number(total), low.length);
  return out;
}

// 尺码段：XS–5XL、1X–5X、0X；评论规格一般是「Black / M」「Floral, 2XL」
const SIZE_TOKEN = /^(?:x{0,3}s|m|x{0,4}l|[2-6]xl|[0-6]x)$/i;
/** 评论规格 → 读到的尺码段（矩阵硬门「尺码可读」用）。rows = 带规格的评论条数，太少时不下“读不到”的结论。 */
export function sizesFromSkus(skus = []) {
  const sizes = [];
  let rows = 0;
  for (const s of skus) {
    if (!s || !String(s).trim()) continue;
    rows += 1;
    for (const t of String(s).split(/[\s,/|;:()\-_]+/)) if (SIZE_TOKEN.test(t) && !sizes.includes(t.toUpperCase())) sizes.push(t.toUpperCase());
  }
  return { sizes, rows };
}

/** 有痛点的低星评论例句（产品档案“差评”行用）。 */
export function painExamples(rows = [], tag, limit = 2) {
  return rows.filter((r) => Number(r.rating) <= 2 && painTagsFor(r.text).includes(tag)).slice(0, limit).map((r) => shortText(r.text, 120));
}
