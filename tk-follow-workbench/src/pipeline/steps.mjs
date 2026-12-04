// 后手跟随爆款的 8 个步骤：定义、对应的后台任务、每步状态怎么算（看库里的数据，不靠人记）。
import { isTarget } from '../domain/brands.mjs';
import { fusionReadiness } from '../domain/fusion.mjs';
import { DEFAULT_DETAIL_RANGE, DETAIL_DATASETS } from '../providers/echotik-detail.mjs';

// 项目参数 echotikDetail 的默认值（项目 PUT 可改）：详情页采集的日期区间和每批款数
export const DETAIL_PARAM_DEFAULTS = { ...DEFAULT_DETAIL_RANGE, batch: 10 };
export const detailParamsFor = (project) => ({ ...DETAIL_PARAM_DEFAULTS, ...(project?.params?.echotikDetail || {}) });

export const STEPS = [
  { no: 1, key: 'brands', title: '品牌设计语言', page: '/brands.html', goal: '找到美国受青中年女性欢迎、销售中位价 ≥ $180 的品牌；下载类目图片全量打标，抽象出品牌设计语言', jobs: ['brand.import', 'brand.crawl', 'brand.tag', 'brand.language'] },
  { no: 2, key: 'echotik', title: 'Echotik 商品榜抓取', page: '/products.html', goal: '导入 Echotik 商品库官方导出的 top1000（按导出顺序），按动销筛选；图片打标；对候选款采详情页（区间销量、每日销量、低星评论）', jobs: ['echotik.collect', 'products.import', 'products.filter', 'products.covers', 'products.tag', 'echotik.detail'] },
  { no: 3, key: 'grid', title: '人群 × 场景格子', page: '/grid.html', goal: '按人群、场景（、风格）给产品归格，找销售机会', jobs: ['grid.assign'] },
  { no: 4, key: 'funnel', title: '8 轮漏斗', page: '/funnel.html', goal: '品牌语言 × 1000 款交叉比对 → 放进格子 → 漏斗筛选；每个目标品牌重复一遍', jobs: ['funnel.run'] },
  { no: 5, key: 'competitors', title: '竞品数据与定价', page: '/selections.html#pricing', goal: '对选出的款补一轮竞品数据，给定价和成本核算做参考', jobs: ['competitors.collect', 'competitors.python'] },
  { no: 6, key: 'assets', title: 'TK 图片视频与链接', page: '/selections.html#assets', goal: '整理对应产品的 TK 详细图片、视频和链接，方便开品和图片视频同事', jobs: ['assets.collect'] },
  { no: 7, key: 'fusion', title: '溶图（Seedream 5.5）', page: '/studio.html', goal: '产品开发同事完成溶图：保存大牌参考链接，出对照图和单独图', jobs: ['seedream.generate'] },
  { no: 8, key: 'copy', title: '卖点文案', page: '/selections.html#copy', goal: '根据 TK 产品和参考大牌整理卖点文案，给图片、视频、运营准备前置资料', jobs: ['copy.generate'] },
];

export const JOB_STEP = Object.fromEntries(STEPS.flatMap((s) => s.jobs.map((j) => [j, s.key])));

// 一键推进：上一个任务成功后自动排下一个（到需要人判断的地方停）
export const CHAIN = {
  'echotik.collect': 'products.filter',
  // 详情采完（每日销量 → 2–5 月销量、低星评论 → 差评占比和痛点）重跑漏斗
  'echotik.detail': 'funnel.run',
  'products.import': 'products.filter',
  'products.filter': 'products.tag',
  'products.tag': 'grid.assign',
  'grid.assign': 'funnel.run',
  'competitors.collect': 'assets.collect',
  'assets.collect': 'copy.generate',
};

const status = (done, total, partial) => (total > 0 && done >= total ? 'done' : (partial || done > 0) ? 'partial' : 'todo');

/** 项目每一步的状态、计数、卡点。 */
export function projectSteps({ store, repo, project, threshold = 180 }) {
  const jobs = store.listJobs({ projectId: project.id, limit: 300 });
  const brands = repo.listBrands();
  const stats = repo.brandStats();
  const projectBrands = (project.brandIds || []).map((id) => brands.find((b) => b.id === id)).filter(Boolean);
  const targets = brands.filter((b) => isTarget(b, threshold));
  const counts = repo.countProjectProducts(project.id);
  const funnelRows = repo.listFunnel(project.id);
  const selections = repo.listSelections(project.id);
  const detailRange = detailParamsFor(project);
  const out = [];
  for (const step of STEPS) {
    const stepJobs = jobs.filter((j) => step.jobs.includes(j.type));
    const running = stepJobs.find((j) => ['running', 'queued'].includes(j.status));
    const blocked = stepJobs.find((j) => j.status === 'blocked');
    const failed = stepJobs.find((j) => j.status === 'failed' && !stepJobs.some((k) => k.type === j.type && k.createdAt > j.createdAt && k.status === 'done'));
    let state = 'todo';
    let metrics = {};
    const hints = [];
    if (step.key === 'brands') {
      const withLang = projectBrands.filter((b) => (b.language?.sampleCount || 0) > 0);
      metrics = { 目标品牌: targets.length, 本项目品牌: projectBrands.length, 有设计语言: withLang.length, 品牌商品: projectBrands.reduce((a, b) => a + (stats[b.id]?.products || 0), 0), 已打标: projectBrands.reduce((a, b) => a + (stats[b.id]?.tagged || 0), 0) };
      if (!projectBrands.length) hints.push('先给项目选目标品牌');
      state = status(withLang.length, projectBrands.length);
    } else if (step.key === 'echotik') {
      // 详情页采集覆盖（项目参数里的区间）：三项都齐的款数 / 采过但没齐的款数
      const cov = repo.detailCoverage(repo.projectCandidateIds(project.id), detailRange);
      let detailFull = 0;
      let detailPartial = 0;
      for (const row of cov.values()) {
        const statuses = DETAIL_DATASETS.map((k) => row[k]?.status || 'not_collected');
        if (statuses.every((x) => x === 'complete')) detailFull += 1;
        else if (statuses.some((x) => x !== 'not_collected')) detailPartial += 1;
      }
      metrics = { 'top 商品': counts.kept, 已筛掉: counts.dropped, 已打标: counts.tagged, 已采详情: `${detailFull} 款`, 详情待补: detailPartial };
      if (detailPartial) hints.push(`${detailPartial} 款详情没采齐（${detailRange.start} 至 ${detailRange.end}），可以再跑一次详情采集补缺`);
      state = counts.kept ? (counts.tagged >= counts.kept ? 'done' : 'partial') : 'todo';
      if (counts.kept && counts.tagged < counts.kept) hints.push(`${counts.kept - counts.tagged} 款还没打标`);
    } else if (step.key === 'grid') {
      const opp = project.stepState?.grid?.opportunities || [];
      metrics = { 已归格: counts.gridded, 机会格子: opp.filter((c) => c.opportunity).length };
      state = status(counts.gridded, counts.kept);
    } else if (step.key === 'funnel') {
      const byBrand = new Set(funnelRows.map((r) => r.brandId));
      const dest = {};
      for (const r of funnelRows) dest[r.destination] = (dest[r.destination] || 0) + 1;
      metrics = { 已比对品牌: `${byBrand.size}/${projectBrands.length}`, ...dest };
      state = status(projectBrands.filter((b) => byBrand.has(b.id)).length, projectBrands.length);
      if (state === 'done' && !selections.length) hints.push('人工复核后把款加入打样名单');
    } else if (step.key === 'competitors') {
      const done = selections.filter((s) => s.competitors?.stats?.n || s.pricing?.decision).length;
      metrics = { 打样名单: selections.length, 已补竞品: done, 已定价: selections.filter((s) => s.pricing?.decision).length };
      state = status(done, selections.length);
    } else if (step.key === 'assets') {
      // 有本地 TK 参考图，并且有商品链接或视频，算整理好了
      const ready = selections.filter((s) => {
        const assets = repo.listAssets(s.id);
        return assets.some((a) => a.kind === 'tk_image' && a.localPath) && (assets.some((a) => ['link', 'video'].includes(a.kind)) || s.status === 'assets-ready');
      });
      const done = ready.length;
      const partial = selections.filter((s) => repo.listAssets(s.id).length > 0).length;
      metrics = { 已整理: `${done}/${selections.length}`, 有素材: partial };
      state = status(done, selections.length);
    } else if (step.key === 'fusion') {
      const ready = selections.filter((s) => fusionReadiness({ generations: repo.listGenerations({ selectionId: s.id }), brandRefs: s.fusion?.brandRefs || [] }).ready).length;
      metrics = { 溶图完成: `${ready}/${selections.length}`, 生成次数: repo.listGenerations({ projectId: project.id, limit: 10000 }).length };
      state = status(ready, selections.length);
    } else if (step.key === 'copy') {
      const done = selections.filter((s) => s.copy?.dossier?.sellingPoints?.positioning?.en).length;
      metrics = { 文案完成: `${done}/${selections.length}` };
      state = status(done, selections.length);
    }
    if (blocked) { state = 'blocked'; hints.unshift(blocked.message || blocked.error); }
    else if (running) state = 'running';
    else if (failed) hints.unshift(`最近一次「${failed.title}」失败：${failed.error.slice(0, 120)}`);
    const manual = project.stepState?.[step.key]?.manual;
    if (manual === 'done') state = 'done';
    out.push({ ...step, state, metrics, hints, lastJob: stepJobs[0] || null, runningJob: running || null, blockedJob: blocked || null });
  }
  return out;
}
