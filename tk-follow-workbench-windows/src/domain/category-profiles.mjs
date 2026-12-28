// 品类档案：用显式配置替代正则猜品类名称。
// 优先级：项目手动覆盖 (project.params.matrix / funnel) > 品类档案 (CATEGORY_PROFILES) > 全局默认 (MATRIX_DEFAULTS)
// 注意：不改变 C1–C6 构成与方向、C5 去顶逻辑、A/B 档结构与兜底安全阀。
import { getL3Info } from './echotik-taxonomy-map.mjs';

export const CATEGORY_PROFILES = {
  dress: {
    id: 'dress',
    label: '连衣裙',
    isDressProject: true,
    fitGate: 'apply',
    fitByImage: true,
    vetoWords: ['bodycon', 'corset', 'shapewear', 'sheath', 'slim fit', 'slim-fit', 'fitted', 'costume', 'cosplay'],
    // P0
    priceMin: 25,
    priceMax: 50,
    langPriceMin: 150,
    minElements: 3,
    // P1
    minCount: 10,
    minLanguage: 3,
    minLift: 1.5,
    maxTopShare: 0.5,
  },
  swimwear: {
    id: 'swimwear',
    label: '泳装 / 比基尼',
    isDressProject: false,
    fitGate: 'exempt',
    fitByImage: false,
    vetoWords: ['costume', 'cosplay'],
    // P0
    priceMin: 15,
    priceMax: 45,
    langPriceMin: 95,
    minElements: 5,
    // P1
    minCount: 10,
    minLanguage: 3,
    minLift: 1.5,
    maxTopShare: 0.5,
  },
  sportswear: {
    id: 'sportswear',
    label: '运动服饰 / 运动内衣',
    isDressProject: false,
    fitGate: 'exempt',
    fitByImage: false,
    vetoWords: ['costume', 'cosplay'],
    // P0
    priceMin: 18,
    priceMax: 55,
    langPriceMin: 120,
    minElements: 3,
    // P1
    minCount: 10,
    minLanguage: 3,
    minLift: 1.5,
    maxTopShare: 0.5,
  },
  skirt: {
    id: 'skirt',
    label: '半身裙',
    isDressProject: false,
    fitGate: 'apply',
    fitByImage: true,
    vetoWords: ['costume', 'cosplay'],
    // P0
    priceMin: 20,
    priceMax: 45,
    langPriceMin: 130,
    minElements: 3,
    // P1
    minCount: 10,
    minLanguage: 3,
    minLift: 1.5,
    maxTopShare: 0.5,
  },
  // 未单独精调的新品类中性兜底
  default: {
    id: 'default',
    label: '通用服装',
    isDressProject: false,
    fitGate: 'apply',
    fitByImage: false,
    vetoWords: ['costume', 'cosplay'],
    priceMin: 20,
    priceMax: 50,
    langPriceMin: 150,
    minElements: 3,
    minCount: 10,
    minLanguage: 3,
    minLift: 1.5,
    maxTopShare: 0.5,
  },
};

const L2_TO_PROFILE = {
  '842504': 'dress',   // 女士连衣裙
  '846224': 'swimwear', // 泳装&冲浪服&潜水服
  '834568': 'sportswear', // 运动服饰
  '842888': 'swimwear', // 女士内衣（贴身豁免，暂借贴身档案兜底，后续可单拆 underwear）
};

/**
 * 显式解析项目所属品类档案（优先 EchoTik L3 → L2 → params.taxonomy → superCategory 兜底）。
 * 不再靠正则猜中文品类名；若完全未指定品类（兼容老单元测试/旧连衣裙项目），默认回退 dress。
 */
export function resolveCategoryProfile(project = {}) {
  const etIds = Array.isArray(project?.params?.filter?.echotikCategoryIds)
    ? project.params.filter.echotikCategoryIds.map(String).filter(Boolean)
    : [];
  const taxId = String(project?.params?.taxonomy || '').trim();

  // 1) 按 EchoTik L3 查精调库映射
  const l3Id = etIds[2] || (etIds.length && getL3Info(etIds.at(-1)) ? etIds.at(-1) : '');
  if (l3Id) {
    const info = getL3Info(l3Id);
    if (info?.curatedTaxonomyId && CATEGORY_PROFILES[info.curatedTaxonomyId]) {
      return CATEGORY_PROFILES[info.curatedTaxonomyId];
    }
    if (info?.superCategory === '内衣家居') {
      return { ...CATEGORY_PROFILES.default, id: 'intimates', label: info.l3Label, fitGate: 'exempt', fitByImage: false };
    }
  }

  // 2) 按 EchoTik L2 查档案
  const l2Id = etIds[1] || '';
  if (l2Id && L2_TO_PROFILE[l2Id] && CATEGORY_PROFILES[L2_TO_PROFILE[l2Id]]) {
    return CATEGORY_PROFILES[L2_TO_PROFILE[l2Id]];
  }

  // 3) 按显式 taxonomy id 查档案
  if (taxId && CATEGORY_PROFILES[taxId]) {
    return CATEGORY_PROFILES[taxId];
  }

  // 4) 兼容旧连衣裙项目和无品类信息的单元测试
  if (!etIds.length && !taxId && (!project?.category || project.category === '连衣裙')) {
    return CATEGORY_PROFILES.dress;
  }

  return CATEGORY_PROFILES.default;
}

/** 供前端新建项目弹窗使用的精简档案表（含 L2/L3 映射提示）。 */
export function categoryProfilesView() {
  return {
    profiles: CATEGORY_PROFILES,
    l2Map: L2_TO_PROFILE,
  };
}
