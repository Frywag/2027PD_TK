// 步骤 8：根据 TK 产品和参考的大牌产品，整理卖点文案和产品档案。
// 结构照搬《无袖缩褶格纹连衣裙_产品档案_2026.10.20.xlsx》的 4 个工作表：
//  1 产品档案（一 基本信息 … 八 方法论预筛）  2 卖点（主图+详情页）  3 尺码表与差评分析  4 TK运营部要求的标准资料（12 项）
import { buildXlsx } from '../lib/xlsx.mjs';
import { AXES, flatAxes } from './tagging.mjs';

export const FORBIDDEN_RULES = [
  '不用品牌名、商标名做标题或卖点（包括参考品牌和它的款名，例如 Nap Dress）',
  '不写没验证过的功效和数据（例如“100% 不起球”“全网最低价”）',
  '不照搬原款印花、刺绣图案和具体结构，只借廓形和通用工艺（缩褶、泡泡袖、蕾丝、层叠裙摆……）',
  '不做与选品场景冲突的定位（例如春夏休闲款写成晚宴礼服）',
];

export const OPS_PACK_ITEMS = ['款号', '子类目', '参考图+来源', '目标人群', '价格带', '季节', '预设标签', '好属性命中', '选品来源', '高清图', '卖点', '尺码'];

/**
 * 档案「七 TK 评论」的自动草稿：来自 Echotik 详情页采到的评论首页（低星优先，每页 50 条）。
 * 只填空白项，人工写过的不动；没有采到评论时返回 null。
 */
export function reviewsFromStats(stats = {}) {
  if (!stats || stats.source !== 'echotik-ui') return null;
  const counts = stats.painCounts || {};
  const tags = stats.painTags || [];
  const date = String(stats.capturedAt || '').slice(0, 10);
  const bad = `${stats.bad ?? 0}${stats.badExact === false ? '+' : ''}`;
  return {
    评论口径: `Echotik 评论列表首页（低星优先，每页 50 条）实采 ${stats.sampleSize ?? 0} 条${stats.total != null ? `；详情页评论总数 ${stats.total}` : ''}；其中 1–2 星 ${bad} 条${stats.badExact === false ? '（首页全是低星，实际更多）' : ''}${date ? `；采集于 ${date}` : ''}`,
    好评共性: '',
    小毛病: tags.length ? tags.map((t) => `${t} ${counts[t] || 0} 条`).join('、') : (stats.bad ? '低星评论没有命中常见痛点词，需要人工看原文' : '首页没有 1–2 星评论'),
    complaints: tags.map((t) => ({ 差评问题: t, 条数: counts[t] || 0, 打版方向: '' })),
    低星原文: (stats.lowStarSamples || []).slice(0, 5),
  };
}

const blank = (v) => v == null || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && !v.length);
function fillReviews(existing, auto) {
  if (!auto) return existing || { 评论口径: '', 好评共性: '', 小毛病: '', complaints: [] };
  if (!existing) return auto;
  const out = { ...existing };
  for (const [k, v] of Object.entries(auto)) if (blank(out[k])) out[k] = v;
  return out;
}

const fmtMoney = (n) => (n == null || n === '' ? '' : `$${Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 })}`);
const fmtNum = (n) => (n == null || n === '' ? '' : Number(n).toLocaleString('en-US'));

/** 从选品数据自动拼出档案里能自动填的部分。 */
export function buildDossier({ selection = {}, product = {}, tags = {}, grid = {}, match = {}, brand = {}, funnel = {}, pricing = {}, brandRefs = [], existing = {}, taxonomy = null }) {
  const flat = flatAxes(tags);
  // 设计特征用商品所属品类库的轴名，带上库里的英文说法（写英文卖点时用得上）
  const axisDefs = taxonomy?.axes || null;
  const describe = Object.entries(flat).filter(([k]) => (axisDefs ? axisDefs[k]?.group === 'axes' : AXES[k])).map(([k, v]) => {
    if (!axisDefs) return `${AXES[k].label}:${v}`;
    const en = axisDefs[k].valueDefs.find((d) => d.name === v)?.en;
    return `${axisDefs[k].label}:${v}${en ? `(${en})` : ''}`;
  }).join('，');
  const rounds = Object.fromEntries((funnel.rounds || []).map((r) => [r.key, r]));
  const ref = brandRefs[0] || {};
  const auto = {
    basic: {
      中文名: product.cn_name || '', 'TikTok 标题(英)': product.title || '', 商品ID: product.id || '',
      TK链接: product.id ? `https://shop.tiktok.com/view/product/${product.id}?region=US` : '', EchoTik链接: product.url || '',
      店铺: product.shop || '', 类目: product.category || '', 价格区间: product.price_min != null ? `${fmtMoney(product.price_min)} - ${fmtMoney(product.price_max)}` : '',
      均价: fmtMoney(product.price), 佣金率: product.commission || '', 上架时间: (product.listed_at || '').slice(0, 10),
    },
    sales: {
      '近30天销量/成交': `${fmtNum(product.sales_30d)} 件 / ${fmtMoney(product.gmv_30d)}`, '累计销量/成交': `${fmtNum(product.sales_total)} 件 / ${fmtMoney(product.gmv_total)}`,
      达人数: fmtNum(product.creators), 视频数: fmtNum(product.videos), 直播数: fmtNum(product.lives),
    },
    basis: {
      分组: funnel.grade || funnel.destination || '', '人群×场景': grid.cell ? `${grid.crowd} × ${grid.scene}` : '', 风格: grid.styleName ? `${grid.style} ${grid.styleName}` : '',
      标题命中: (grid.occasionHits || []).join('、'), 入选通道: rounds.language?.reason || '',
    },
    language: {
      判定: match.tier || '', 对应品牌: brand.name || '', 可信度: match.score != null ? String(match.score) : '',
      设计特征: describe, 签名: (match.signature?.words || []).join('、') || (match.signature?.valueHit ? '图案/面料命中' : ''),
    },
    brandRef: { 对照款: ref.title || '', 官网价: ref.price ? fmtMoney(ref.price) : '', 官网链接: ref.url || '', 相似度: ref.similarity || '', 相同点: ref.same || '', 借鉴: ref.borrow || '' },
    methodology: {
      否决层: rounds.veto?.reason || '', 价差: rounds.dupe?.checks?.价差?.detail || '', 设计驱动: rounds.dupe?.checks?.设计驱动?.detail || '',
      季节: rounds.demand?.checks?.季节?.detail || '', 成交结构: rounds.demand?.checks?.成交结构?.detail || '', 持续性: rounds.demand?.checks?.持续性?.detail || '',
    },
    pricing: pricing.decision ? { 建议售价: fmtMoney(pricing.decision.price), 采购价上限: `¥${pricing.decision.limitCny}`, 口径: pricing.decision.formula } : {},
  };
  const opsDefaults = {
    款号: selection.styleCode || '', 子类目: product.category || '', '参考图+来源': `AI 溶图 + TK ${auto.basic.TK链接}`, 目标人群: grid.crowd ? `${grid.crowd}（25–45 岁美国女性）` : '',
    价格带: pricing.decision ? fmtMoney(pricing.decision.price) : '', 季节: (grid.timeTags || []).filter((t) => ['春夏', '秋冬'].includes(t)).join('/') || '',
    预设标签: [flat.motif, flat.texture, flat.length, grid.styleName].filter(Boolean).join(' / '), 好属性命中: (match.hits || []).map((h) => h).join('、'),
    选品来源: `后手跟随爆款 · ${brand.name || ''} 设计语言 · ${funnel.destination || ''}`, 高清图: '见素材包', 卖点: '', 尺码: '见尺码表',
  };
  return {
    version: 1,
    auto,
    // 人工填写/大模型生成的部分；已有内容不覆盖
    reviews: fillReviews(existing.reviews, reviewsFromStats(product.reviewStats)),
    sellingPoints: existing.sellingPoints || { positioning: { cn: '', en: '' }, evidence: [], priorities: [], mainImages: [], detailModules: [], forbidden: [...FORBIDDEN_RULES] },
    sizeChart: existing.sizeChart || [],
    opsPack: existing.opsPack || OPS_PACK_ITEMS.map((name, i) => ({ 序号: i + 1, 名称: name, 详细: opsDefaults[name] || '', 备注: '' })),
    notes: existing.notes || '',
  };
}

export function copyPrompt(dossier, { brandNames = [] } = {}) {
  const a = dossier.auto || {};
  return `你是 TikTok Shop 美国站女装的产品文案策划。根据下面的资料，为我们自己的款写卖点文案。
要求：
- 目标人群 25–45 岁美国女性；英文要地道、短句；中文给团队看。
- 只用资料里有依据的卖点；没有依据的写进“能不能直接用=改良后才能用”。
- 绝对不要出现这些品牌名或它们的款名：${brandNames.join(', ') || '（无）'}。
- 文案禁区：${FORBIDDEN_RULES.join('；')}

资料：
基本信息：${JSON.stringify(a.basic)}
销售数据：${JSON.stringify(a.sales)}
入选依据：${JSON.stringify(a.basis)}
设计语言：${JSON.stringify(a.language)}
官网对照：${JSON.stringify(a.brandRef)}
方法论预筛：${JSON.stringify(a.methodology)}
TK 评论：${JSON.stringify(dossier.reviews)}

只返回 JSON：
{"positioning":{"cn":"一句话定位","en":"one-line positioning"},
 "evidence":[{"卖点":"","TK标题":"标题里的依据","好评":"","差评":"","品牌怎么说":"大牌的说法（不写品牌名）","我们怎么用":""}],
 "priorities":[{"优先级":1,"卖点中文":"","英文短句":"","证据":"","能不能直接用":"可以直接用|改良后才能用"}],
 "mainImages":[{"图":"主图1","画面":"","图上文字EN":"","中文":"","解决什么":""}],
 "detailModules":[{"顺序":1,"模块":"","内容":"","对应买家问题":""}]}
evidence 写 5–9 条，priorities 与之对应，mainImages 正好 9 张，detailModules 5–8 个。`;
}

/** 没配大模型时的模板草稿：根据标签和格子写一版，标明待改。 */
export function templateCopy(dossier) {
  const a = dossier.auto || {};
  const lang = a.language?.设计特征 || '';
  const scene = a.basis?.['人群×场景'] || '';
  const points = [
    { cn: '版型显瘦', en: 'Flattering silhouette', from: lang },
    { cn: `适合${scene.split('×')[1]?.trim() || '日常'}`, en: 'Made for your plans', from: scene },
    { cn: '设计细节有记忆点', en: 'Details that stand out', from: a.language?.签名 || '' },
    { cn: '面料舒适', en: 'Comfortable all day', from: lang },
    { cn: '尺码包容', en: 'Size-inclusive fit', from: a.basis?.['人群×场景'] || '' },
  ];
  return {
    positioning: { cn: `（草稿）${scene} 的高性价比设计款`, en: '(draft) Designer look, everyday price.' },
    evidence: points.map((p) => ({ 卖点: p.cn, TK标题: a.basic?.['TikTok 标题(英)'] || '', 好评: '', 差评: '', 品牌怎么说: '', 我们怎么用: `依据：${p.from}` })),
    priorities: points.map((p, i) => ({ 优先级: i + 1, 卖点中文: p.cn, 英文短句: p.en, 证据: p.from, 能不能直接用: '改良后才能用' })),
    mainImages: Array.from({ length: 9 }, (_, i) => ({ 图: `主图${i + 1}`, 画面: i === 0 ? '白底正面全身' : '', 图上文字EN: '', 中文: '', 解决什么: '' })),
    detailModules: ['版型与尺码', '面料细节', '场景搭配', '尺码表', '洗护说明'].map((m, i) => ({ 顺序: i + 1, 模块: m, 内容: '', 对应买家问题: '' })),
    draft: true,
  };
}

/** 合规检查：品牌名、商标款名、绝对化用语。 */
export function complianceCheck(textOrObject, { brandNames = [], extraTerms = ['Nap Dress'] } = {}) {
  // 文案禁区本身会提到品牌款名和“100%”，不能拿来检查
  const subject = textOrObject && typeof textOrObject === 'object' ? { ...textOrObject, forbidden: undefined } : textOrObject;
  const text = typeof subject === 'string' ? subject : JSON.stringify(subject || {});
  const warnings = [];
  for (const name of [...brandNames, ...extraTerms]) {
    if (!name || name.length < 3) continue;
    const pattern = new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s*')}\\b`, 'i');
    if (pattern.test(text)) warnings.push({ type: '品牌/商标', term: name, message: `出现了“${name}”，不能用品牌名或款名做卖点` });
  }
  for (const [pattern, label] of [[/\b(best|#1|number one|cheapest|guaranteed)\b/i, '绝对化用语'], [/全网最|第一|100%/, '绝对化/未验证数据']]) {
    const m = text.match(pattern);
    if (m) warnings.push({ type: label, term: m[0], message: `“${m[0]}”属于${label}，确认有依据再用` });
  }
  return warnings;
}

/** 导出 4 个工作表的产品档案。 */
export function dossierXlsx(dossier, { title = '产品档案' } = {}) {
  const a = dossier.auto || {};
  const section = (name, obj) => [[name, ''], ...Object.entries(obj || {}).map(([k, v]) => [k, typeof v === 'object' ? JSON.stringify(v) : String(v ?? '')])];
  const r = dossier.reviews || {};
  const sheet1 = [
    ...section('一 基本信息', a.basic), ...section('二 销售数据', a.sales), ...section('三 入选依据', a.basis), ...section('四 设计语言', a.language),
    ...section('五 官网对照', a.brandRef), ...section('六 定价', a.pricing),
    ['七 TK评论', ''], ['评论口径', r.评论口径 || ''], ['好评共性', r.好评共性 || ''], ['小毛病', r.小毛病 || ''],
    ...(r.complaints || []).map((c) => [`差评：${c.差评问题 || c.问题 || ''}`, `${c.条数 || ''} 条；打版方向：${c.打版方向 || ''}`]),
    ...(r.低星原文 || []).map((t, i) => [`低星原文 ${i + 1}`, t]),
    ...section('八 方法论预筛', a.methodology),
  ];
  const sp = dossier.sellingPoints || {};
  const sheet2 = [
    ['一 一句话定位', ''], ['中文', sp.positioning?.cn || ''], ['English', sp.positioning?.en || ''], ['', ''],
    ['二 证据矩阵', ''], ['卖点 | ①TK标题 | ②好评 | ②差评 | ③品牌怎么说 | 我们怎么用', ''],
    ...(sp.evidence || []).map((e) => [e.卖点 || '', [e.TK标题, e.好评, e.差评, e.品牌怎么说, e.我们怎么用].map((x) => x || '').join(' | ')]),
    ['', ''], ['三 优先级', ''],
    ...(sp.priorities || []).map((p) => [`${p.优先级 || ''}. ${p.卖点中文 || ''}`, `${p.英文短句 || ''}（${p.能不能直接用 || ''}）证据：${p.证据 || ''}`]),
    ['', ''], ['四 主图 9 张', ''],
    ...(sp.mainImages || []).map((m) => [m.图 || '', `${m.画面 || ''} | EN: ${m.图上文字EN || ''} | ${m.中文 || ''} | 解决：${m.解决什么 || ''}`]),
    ['', ''], ['五 详情页模块', ''],
    ...(sp.detailModules || []).map((m) => [`${m.顺序 || ''}. ${m.模块 || ''}`, `${m.内容 || ''}（${m.对应买家问题 || ''}）`]),
    ['', ''], ['六 文案禁区', ''], ...(sp.forbidden || FORBIDDEN_RULES).map((f, i) => [String(i + 1), f]),
  ];
  const sizeHeaders = ['尺码', '胸围cm', '腰围cm', '臀围cm', '胸围inch', '腰围inch', '臀围inch'];
  return buildXlsx([
    { name: '产品档案', headers: ['项目', title], rows: sheet1, widths: [22, 90] },
    { name: '卖点（主图+详情页）', headers: ['项目', '内容'], rows: sheet2, widths: [26, 100] },
    { name: '尺码表与差评分析', headers: sizeHeaders, rows: (dossier.sizeChart || []).map((s) => sizeHeaders.map((h) => s[h] ?? '')), widths: [10, 12, 12, 12, 12, 12, 12] },
    { name: 'TK运营部要求的标准资料', headers: ['序号', '名称', '详细', '备注'], rows: (dossier.opsPack || []).map((o) => [o.序号, o.名称, o.详细, o.备注]), widths: [6, 16, 80, 30] },
  ]);
}
