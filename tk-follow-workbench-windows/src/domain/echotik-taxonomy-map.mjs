// EchoTik 服装三级类目（L3）→ 72 维品牌设计语言总词典映射与按 L3 动态切片。
// 原则：全服装维护 1 套总词典（data/apparel_master_72.json），所有项目统一对齐到 EchoTik 三级类目（L3）。
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { APP_DIR } from '../config.mjs';
import { getApparelCategories } from './echotik-categories.mjs';
import { compileTaxonomy, FORMAT } from './taxonomy.mjs';

const MASTER_PATH = join(APP_DIR, 'data', 'apparel_master_72.json');
let masterCache = null;

export function loadMaster72() {
  if (masterCache) return masterCache;
  if (!existsSync(MASTER_PATH)) return null;
  masterCache = JSON.parse(readFileSync(MASTER_PATH, 'utf8'));
  return masterCache;
}

// 明确绑定到已精调的 tk-taxonomy/1 词典的 EchoTik L3（保持既有连衣裙/半身裙/运动服饰/泳装打分完全兼容）
const CURATED_L3 = {
  // 女士连衣裙（全部 4 个 L3）
  '601281': 'dress', '601271': 'dress', '601270': 'dress', '961672': 'dress',
  '1091592': 'dress', '804744': 'dress', '963976': 'dress',
  // 半身裙 / 短裙
  '601264': 'skirt', '854928': 'skirt', '804872': 'skirt', '963720': 'skirt',
  // 运动服饰 L3
  '603729': 'sportswear', '836104': 'sportswear', '835976': 'sportswear', '603704': 'sportswear',
  '603705': 'sportswear', '603706': 'sportswear', '835720': 'sportswear', '603042': 'sportswear',
  '2153360': 'sportswear', '835848': 'sportswear', '963592': 'sportswear',
  // 泳装 L3
  '846864': 'swimwear', '847248': 'swimwear', '846992': 'swimwear', '846608': 'swimwear',
  '846736': 'swimwear', '847120': 'swimwear', '846352': 'swimwear', '846480': 'swimwear',
  '847376': 'swimwear', '811024': 'swimwear', '700751': 'swimwear', '804104': 'swimwear',
};

/** 从 EchoTik L3（及其父级 L2）推断 72 维总词典的「5 大类（适用品类）」。 */
export function inferSuperCategoryForL3(l3Label = '', l2Label = '') {
  const s = `${l3Label} ${l2Label}`;
  if (/(夹克|风衣|大衣|外套|马甲|羽绒|棉服|雨衣|防晒衣)/.test(l3Label)) return '外套';
  if (/(文胸|内衣|内裤|塑身|睡衣|睡裙|睡袍|浴袍|家居服|袜|泳衣|比基尼|坦基尼|潜水)/.test(s)) return '内衣家居';
  if (/(连衣裙|婚纱|伴娘|连体|套装|西服套装|裙装|舞蹈服|校服)/.test(s)) return '连体';
  if (/(裤|半身裙|短裙|裙裤|下装)/.test(s)) return '下装';
  if (/(上装|上衣|衬衫|短袖|T恤|背心|吊带|抹胸|毛衣|针织|卫衣|Polo|球衣)/i.test(s)) return '上装';
  return '上装';
}

let l3IndexCache = null;
export function getL3Index(tree = getApparelCategories()) {
  if (l3IndexCache) return l3IndexCache;
  const map = new Map();
  for (const l1 of tree) {
    for (const l2 of l1.children || []) {
      for (const l3 of l2.children || []) {
        const superCategory = inferSuperCategoryForL3(l3.label, l2.label);
        map.set(String(l3.id), {
          l1Id: String(l1.id), l1Label: l1.label,
          l2Id: String(l2.id), l2Label: l2.label,
          l3Id: String(l3.id), l3Label: l3.label,
          superCategory,
          curatedTaxonomyId: CURATED_L3[String(l3.id)] || '',
        });
      }
    }
  }
  l3IndexCache = map;
  return map;
}

export function getL3Info(l3Id) {
  return getL3Index().get(String(l3Id || '')) || null;
}

// 72 维总词典中每个大类最核心的打标属性（兼顾视觉模型准确率、速度与设计语言区分度）
const CORE_ATTR_CODES_BY_SUPER = {
  '上装': ['1-01', '1-02', '1-03', '2-01', '2-04', '2-05', '4-01', '5-01', '6-01'],
  '下装': ['1-01', '1-02', '1-04', '1-05', '1-06', '1-08', '1-09', '4-01', '5-01', '6-01'],
  '连体': ['1-01', '1-02', '1-04', '1-06', '1-09', '2-01', '2-04', '4-01', '5-01', '6-01'],
  '外套': ['1-01', '1-02', '1-03', '2-01', '2-03', '2-04', '4-01', '5-01', '6-01'],
  '内衣家居': ['1-01', '1-02', '1-03', '2-01', '2-04', '4-01', '4-06', '5-01', '6-01'],
};

const compiledL3Cache = new Map();

/** 从 72 维总词典动态切片生成指定 EchoTik L3 的 tk-taxonomy/1 编译对象。 */
export function buildTaxonomyForL3(l3Id) {
  const key = String(l3Id || '');
  if (compiledL3Cache.has(key)) return compiledL3Cache.get(key);
  const info = getL3Info(key);
  const master = loadMaster72();
  if (!info || !master?.dict?.['属性']) return null;

  const superCat = info.superCategory;
  const preferredCodes = new Set(CORE_ATTR_CODES_BY_SUPER[superCat] || []);
  const allApplicable = master.dict['属性'].filter((a) => !a['辅助'] && !a['前置'] && Array.isArray(a['适用品类']) && a['适用品类'].includes(superCat));
  const picked = allApplicable.filter((a) => preferredCodes.has(a['编号']));
  const chosen = picked.length >= 5 ? picked : allApplicable.slice(0, 10);

  const axes = chosen.map((a, idx) => {
    const code = String(a['编号'] || idx).replace(/[^0-9a-z]/gi, '_');
    const fid = `m_${code}`;
    const shortKey = `k${idx + 1}`;
    const src = String(a['判断来源'] || '');
    const ask = src === '图' ? 'vision' : src === '文' ? 'text' : 'both';
    const values = (a['标签值'] || []).map((v) => ({
      name: v['标签'],
      keywords: v['英文'] ? [v['英文']] : [],
    }));
    return {
      id: fid,
      key: shortKey,
      label: a['属性'],
      group: 'axes',
      ask,
      multi_hit: 'first',
      hint: a['说明'] || `判断${a['属性']}`,
      values,
    };
  });

  // 按主干汇总权重，保证权重之和为 1.0
  const n = Math.max(1, axes.length);
  const baseW = Math.floor((1000 / n)) / 1000;
  const dims = axes.map((f, idx) => ({
    id: f.id,
    label: f.label,
    axes: [f.id],
    weight: idx === axes.length - 1 ? Math.round((1 - baseW * (axes.length - 1)) * 1000) / 1000 : baseW,
  }));

  const raw = {
    format: FORMAT,
    id: `l3_${info.l3Id}`,
    name: `${info.l3Label}`,
    version: master.dict['版本'] || 'v1.0',
    description: `基于 72 维服装品牌设计语言总词典自动按三级类目「${info.l1Label} > ${info.l2Label} > ${info.l3Label} (${info.l3Id})」切片生成（大类：${superCat}）。`,
    aliases: [info.l3Label, `${info.l2Label}/${info.l3Label}`],
    detect: [info.l3Label],
    model_note: `只看主体那件${info.l3Label}，忽略叠穿的其他衣物与配饰。`,
    axes,
    scoring: { dims, thresholds: { a: 0.72, b: 0.62, c: 0.5 } },
  };
  const compiled = compileTaxonomy(raw, { source: 'master72', file: `l3_${info.l3Id}.json` });
  compiledL3Cache.set(key, compiled);
  return compiled;
}

/** 按 EchoTik 类目路径（强制取 L3）解析对应词典：优先精调库，其次 72 维总词典按 L3 动态切片。 */
export function resolveTaxonomyForL3(l3Id, registry) {
  const info = getL3Info(l3Id);
  if (!info) return null;
  // 若用户已为该 L3 保存过自定义库，优先用它
  const custom = registry?.get?.(`l3_${info.l3Id}`);
  if (custom) return custom;
  // 若属于已有精调库（dress / skirt / sportswear / swimwear），沿用精调库保持老项目兼容
  if (info.curatedTaxonomyId) {
    const curated = registry?.get?.(info.curatedTaxonomyId);
    if (curated) return curated;
  }
  return buildTaxonomyForL3(info.l3Id);
}

/** 统一解析项目词典：优先按项目绑定的 EchoTik 三级类目（L3）自动切片/匹配，旧项目兜底原 taxonomy/category。 */
export function resolveTaxonomyForProject(project, registry) {
  const catIds = Array.isArray(project?.params?.filter?.echotikCategoryIds)
    ? project.params.filter.echotikCategoryIds.map(String)
    : [];
  const l3Id = catIds[2] || (catIds.length && getL3Info(catIds.at(-1)) ? catIds.at(-1) : '');
  if (l3Id) {
    const byL3 = resolveTaxonomyForL3(l3Id, registry);
    if (byL3) return byL3;
  }
  return registry.resolve({ id: project?.params?.taxonomy, category: project?.category });
}
