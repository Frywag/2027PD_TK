// 后手跟随爆款的 8 个步骤：定义、对应的后台任务、每步状态怎么算（看库里的数据，不靠人记）。
import { isTarget } from '../domain/brands.mjs';
import { MATRIX_BRAND } from '../domain/funnel.mjs';
import { fusionReadiness } from '../domain/fusion.mjs';
import { DEFAULT_DETAIL_RANGE, DETAIL_DATASETS } from '../providers/echotik-detail.mjs';

// 项目参数 echotikDetail 的默认值（项目 PUT 可改）：详情页采集的日期区间和每批款数
export const DETAIL_PARAM_DEFAULTS = { ...DEFAULT_DETAIL_RANGE, batch: 10 };
export const detailParamsFor = (project) => ({ ...DETAIL_PARAM_DEFAULTS, ...(project?.params?.echotikDetail || {}) });

export const STEPS = [
  { no: 1, key: 'brands', title: '品牌设计语言', page: '/brands.html', goal: '找到美国受青中年女性欢迎、销售中位价 ≥ $180 的品牌；下载类目图片全量打标，抽象出品牌设计语言', jobs: ['brand.import', 'brand.crawl', 'brand.tag', 'brand.language'] },
  { no: 2, key: 'echotik', title: 'Echotik 商品榜抓取', page: '/products.html', goal: '导入 Echotik 商品库官方导出的 top1000（按导出顺序），按动销筛选；图片打标；对候选款采详情页（区间销量、每日销量、低星评论）', jobs: ['echotik.collect', 'products.import', 'products.filter', 'products.covers', 'products.tag', 'echotik.detail'] },
  { no: 3, key: 'grid', title: '格子矩阵', page: '/grid.html', goal: '矩阵版筛选 v1.2：硬门（价格 / 品类 / 贴身词 / 尺码）→ 落进 264 格（人群 × 场景 × 风格）→ lang_k → 六个读数判机会格 → 格内择优 → 配额出约 20 款', jobs: ['matrix.build', 'grid.assign'] },
  { no: 4, key: 'funnel', title: '候选与验证前筛选', page: '/funnel.html', goal: '矩阵名单（正式位 + 探索位）再过当季 / 平替 / 需求 / 能拍 / 分档 / 供应链；旧的“每个品牌 8 轮漏斗”留作对照', jobs: ['funnel.run'] },
  { no: 5, key: 'competitors', title: '竞品数据与定价', page: '/selections.html#pricing', goal: '融合 EchoTik 多路召回/366天补数清洗（流程A）+ TK 详情页一手现价运费对账与高清交互报告（流程B），给出到手价、全年均价与 C_max/P001 成本上限', jobs: ['competitors.collect', 'competitors.python', 'competitors.year', 'competitors.recall', 'competitors.pricing', 'competitors.tk_verify', 'competitors.replay'] },
  { no: 6, key: 'assets', title: 'TK 图片视频与链接', page: '/selections.html#assets', goal: '整理对应产品的 TK 详细图片、视频和链接，方便开品和图片视频同事', jobs: ['assets.collect'] },
  { no: 7, key: 'fusion', title: '溶图（Seedream 5.5）', page: '/studio.html', goal: '产品开发同事完成溶图：保存大牌参考链接，出对照图和单独图', jobs: ['seedream.generate'] },
  { no: 8, key: 'copy', title: '卖点文案', page: '/selections.html#copy', goal: '根据 TK 产品和参考大牌整理卖点文案，给图片、视频、运营准备前置资料', jobs: ['copy.generate'] },
];

export const JOB_STEP = Object.fromEntries(STEPS.flatMap((s) => s.jobs.map((j) => [j, s.key])));

// 一键推进：上一个任务成功后自动排下一个（到需要人判断的地方停）
export const CHAIN = {
  'echotik.collect': 'products.filter',
  // 详情采完（每日销量 → 2–5 月销量、低星评论 → 差评占比和痛点）重建矩阵（含验证前筛选）
  'echotik.detail': 'matrix.build',
  'products.import': 'products.filter',
  'products.filter': 'products.tag',
  'products.tag': 'matrix.build',
  'grid.assign': 'matrix.build',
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
  const funnelRows = repo.listFunnel(project.id).filter((r) => r.brandId !== MATRIX_BRAND);
  const matrixRows = repo.listFunnel(project.id, { brandId: MATRIX_BRAND });
  const selections = repo.listSelections(project.id);
  const detailRange = detailParamsFor(project);
  const out = [];
  for (const step of STEPS) {
    const stepJobs = jobs.filter((j) => step.jobs.includes(j.type));
    const running = stepJobs.find((j) => ['running', 'queued'].includes(j.status));
    // 历史遗留的阻塞/失败任务：只要之后同一步骤已有成功、运行中或排队中的任务，就不再算当前卡点（历史记录保留在库里）
    const superseded = (j, statuses) => stepJobs.some((k) => k.createdAt > j.createdAt && statuses.includes(k.status));
    const blocked = stepJobs.find((j) => j.status === 'blocked' && !superseded(j, ['done', 'running', 'queued']));
    const failed = stepJobs.find((j) => j.status === 'failed' && !superseded(j, ['done', 'running', 'queued', 'blocked'])
      && !stepJobs.some((k) => k.type === j.type && k.createdAt > j.createdAt && k.status === 'done'));
    let state = 'todo';
    let metrics = {};
    const hints = [];
    if (step.key === 'brands') {
      const withLang = projectBrands.filter((b) => (b.language?.sampleCount || 0) > 0);
      metrics = { 目标品牌: targets.length, 官网已采: `${targets.filter((b) => b.meta?.catalog).length}/${targets.length}`, 本项目品牌: projectBrands.length, 有设计语言: withLang.length, 品牌商品: projectBrands.reduce((a, b) => a + (stats[b.id]?.products || 0), 0), 已打标: projectBrands.reduce((a, b) => a + (stats[b.id]?.tagged || 0), 0) };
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
      const mx = project.stepState?.matrix;
      const s = mx?.summary;
      metrics = s ? { 过硬门: `${s.pool ?? s.placed}/${s.cleaned}`, 风格未看图: s.unjudged, 带语言: s.lang, 机会格: s.opportunities, 名单: s.formal != null ? `${s.candidates}（${s.fallbackCandidates ? `兜底验证 ${s.fallbackCandidates}` : `探索 ${s.explore}`}）` : s.candidates } : { 已归格: counts.gridded };
      // 矩阵建过、且之后没有新导入/新打标（版本由任务完成时间判断：最近一次 matrix.build 成功之后没有 products.tag 再成功）
      const lastBuild = stepJobs.find((j) => j.type === 'matrix.build' && j.status === 'done');
      const lastTag = jobs.find((j) => ['products.tag', 'products.import', 'products.filter'].includes(j.type) && j.status === 'done');
      // 品牌设计语言在矩阵建好之后又算过（lang_k 会变）也算过期
      const builtAt = mx?.builtAt || lastBuild?.finishedAt || '';
      const langNewer = s && builtAt ? brands.filter((b) => b.languageUpdatedAt && b.languageUpdatedAt > builtAt) : [];
      const tagNewer = Boolean(lastTag && lastBuild && lastTag.finishedAt > lastBuild.finishedAt);
      state = !s ? (counts.gridded ? 'partial' : 'todo') : tagNewer || langNewer.length ? 'partial' : 'done';
      if (s && tagNewer) hints.push('商品或标签有更新，重建一次矩阵');
      if (langNewer.length) hints.push(`${langNewer.slice(0, 3).map((b) => b.name).join('、')}${langNewer.length > 3 ? ` 等 ${langNewer.length} 个品牌` : ''}的设计语言在建矩阵之后更新过，重建一次矩阵`);
      for (const w of (mx?.warnings || []).slice(0, 2)) hints.push(w);
    } else if (step.key === 'funnel') {
      const dest = {};
      for (const r of matrixRows) dest[r.destination] = (dest[r.destination] || 0) + 1;
      const s = project.stepState?.matrix?.summary;
      metrics = s ? { 名单: s.candidates, 稳妥款: dest['稳妥款'] || 0, 可做款: dest['可做款'] || 0, 待供应链审查: dest['待供应链审查'] || 0, 观察池: dest['观察池'] || 0 } : {};
      const byBrand = new Set(funnelRows.map((r) => r.brandId));
      if (byBrand.size) metrics['旧漏斗对照'] = `${byBrand.size} 个品牌`;
      state = !s ? 'todo' : (dest['稳妥款'] || dest['可做款'] || dest['待供应链审查'] || dest['保留']) && selections.length ? 'done' : 'partial';
      if (s && !selections.length) hints.push('人工复核候选后把款加入打样名单');
    } else if (step.key === 'competitors') {
      const hasComp = (s) => Boolean(s.competitors?.stats?.n || s.competitors?.rows?.length || s.pricing?.decision);
      const hasReport = (s) => Boolean(s.competitors?.workdir || hasComp(s));
      const done = selections.filter(hasComp).length;
      const reported = selections.filter(hasReport).length;
      const priced = selections.filter((s) => Boolean(s.pricing?.decision)).length;
      const suggested = selections.filter((s) => s.pricing?.suggestedPrice != null).length;
      metrics = { 打样名单: selections.length, 已出报告: reported, 已补竞品: done, 已定价: priced };
      state = done > 0
        ? status(done, selections.length, reported > 0 || suggested > 0)
        : (reported > 0 || suggested > 0 ? 'partial' : 'todo');
      if (reported > 0 && done === 0) hints.push(`已生成 ${reported}/${selections.length} 份报告，但核心轨 L1 同款为 0（竞品已进 L2 参考轨，点「打开」看详情）`);
      const flowPricing = project.stepState?.workflow12?.pricing;
      if (state !== 'done' && flowPricing && flowPricing.complete === false && flowPricing.message) hints.push(flowPricing.message);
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
