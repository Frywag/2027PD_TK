// 步骤 7：溶图。把 TK 已验证的版型和目标品牌的设计语言融合成我们的款（Seedream 5.5 生成/编辑）。
// 交付要求（思维导图）：大牌产品参考的链接要保存；溶图要有对照图；溶图要有单独的图。
// 命名：{款号}_fusion_single_{n}.png（单独图）、{款号}_fusion_compare.png（对照图：TK 参考 | 大牌参考 | 我们的溶图）。
import { describeLanguage } from './matching.mjs';
import { flatAxes } from './tagging.mjs';

export const PROMPT_TEMPLATES = {
  fusion: {
    label: '溶图：TK 版型 + 品牌设计语言',
    build: ({ brand = '', languageText = '', keep = '', borrow = '', cost = '', scene = '', ratio = '3:4', refRoles = [] }) => [
      refRoles.length ? refRoles.map((r, i) => `图${i + 1}是${r}`).join('，') + '。' : '图1是 TikTok 已验证的爆款（版型参考），后面的图是品牌官网参考款（设计语言参考）。',
      `保留图1的整体版型、裙长、廓形和可量产的结构${keep ? `（${keep}）` : ''}。`,
      `融入${brand ? `${brand} 的` : '参考品牌的'}设计语言：${borrow || languageText || '签名工艺和配色气质'}。`,
      '只借廓形和通用工艺（缩褶、泡泡袖、蕾丝、层叠裙摆等），不照搬原款印花、刺绣图案和具体结构，画面里不要出现任何品牌 logo 或文字。',
      cost ? `成本控制：${cost}。` : '成本控制：工艺不超过 2 处，面料用常规可量产面料。',
      `生成一张美国电商商品图：模特正面全身，${scene || '干净浅色背景'}，光线柔和均匀，面料纹理清晰，竖版 ${ratio} 构图。`,
    ].join(''),
  },
  variant: {
    label: '改款：在溶图上微调',
    build: ({ change = '', keep = '' }) => `保持图1服装的版型、颜色、面料和所有未提到的细节不变${keep ? `（尤其是${keep}）` : ''}，只做以下修改：${change || '（写要改的地方）'}。输出一张同角度、同光线的商品图。`,
  },
  background: {
    label: '换背景 / 白底图',
    build: ({ scene = '干净的浅灰色摄影棚背景' }) => `保持图1商品的颜色、形状、印花和面料纹理不变，仅将背景换成${scene}，商品完整居中。`,
  },
  flatlay: {
    label: '平铺图',
    build: ({ ratio = '1:1' }) => `把图1里的连衣裙做成白底平铺图：正面平铺，完整展示领口、袖型、裙摆和全部细节，不要模特和衣架，${ratio} 构图，阴影自然。`,
  },
  text2img: {
    label: '文生图',
    build: ({ description = '' }) => description || '白色背景的电商商品照片，一条连衣裙，织物纹理清晰，柔和均匀光线，竖版3:4构图。',
  },
};

/** 根据选品资料给溶图提示词预填内容。 */
export function fusionDefaults({ product = {}, tags = {}, brand = {}, grid = {}, match = {} } = {}) {
  const flat = flatAxes(tags);
  const keep = [flat.length, flat.dress_shape, flat.collar, flat.sleeve_length && `${flat.sleeve_length}${flat.sleeve_shape && flat.sleeve_shape !== '无' ? flat.sleeve_shape : ''}`].filter(Boolean).join('、');
  const language = brand.language || {};
  const borrow = [
    ...(language.classes?.dna || []).slice(0, 4).map((i) => i.value),
    ...Object.values(language.signatureValues || {}).flat().slice(0, 3),
    ...(language.signatureWords || []).slice(0, 3),
  ];
  const sceneMap = { 户外: '户外自然光场景（花园或海边）', 城市: '城市街景或简洁室内' };
  return {
    brand: brand.name || '',
    languageText: describeLanguage(language),
    keep,
    borrow: [...new Set(borrow)].join('、'),
    scene: grid.scene ? sceneMap[grid.scene.split('·')[1]] || '' : '',
    matchTier: match.tier || '',
  };
}

export function fusionFileName(styleCode, kind, n = 1) {
  const code = String(styleCode || 'DRAFT').replace(/[^\w.-]+/g, '_');
  if (kind === 'compare') return `${code}_fusion_compare`;
  return `${code}_fusion_single_${n}`;
}

/** 定稿前检查：至少一张单独图、一张对照图、一条大牌参考链接。 */
export function fusionReadiness({ generations = [], brandRefs = [] } = {}) {
  const finals = generations.filter((g) => g.isFinal && g.status === 'done');
  const singles = finals.filter((g) => g.kind !== 'compare');
  const compares = generations.filter((g) => g.kind === 'compare' && g.status === 'done');
  const refsWithUrl = brandRefs.filter((r) => /^https?:\/\//.test(r.url || ''));
  const missing = [];
  if (!refsWithUrl.length) missing.push('大牌参考链接（至少 1 条）');
  if (!singles.length) missing.push('定稿的溶图单独图');
  if (!compares.length) missing.push('对照图');
  return { ready: missing.length === 0, missing, singles: singles.length, compares: compares.length, brandRefs: refsWithUrl.length };
}
