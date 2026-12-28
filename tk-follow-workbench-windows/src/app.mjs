// 把各部分组装起来：存储、任务、适配层、接口路由。server.mjs 只负责监听端口和退出。
import http from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, basename, extname, resolve, sep } from 'node:path';
import { APP_DIR, SERVICE_NAME, publicConfig } from './config.mjs';
import { createStore } from './store.mjs';
import { createRepo } from './repo.mjs';
import { createAccounts, publicUser, sessionCookie, cookieValue, SESSION_COOKIE } from './host/accounts.mjs';
import { createMonitor, createDiagLog, createNotifier } from './host/monitor.mjs';
import { createJobRunner, JOB_STATUS } from './pipeline/jobs.mjs';
import { registerHandlers, selectionContext, assetFile } from './pipeline/handlers.mjs';
import { findLatestPricingWorkdir, findLatestRecallDir, loadPricingReportInput } from './pipeline/competitor-pricing.mjs';
import { buildCombinedPricingReport, buildStep5PricingXlsx, buildStep5Model } from './pipeline/pricing-report.mjs';
import { buildStep3GridReport, buildStep3Xlsx, buildStep4FunnelReport, buildStep4Xlsx } from './pipeline/stage-reports.mjs';
import { generateStep3Analysis, generateStep4Analysis, generateStep5Analysis } from './pipeline/report-analysis.mjs';
import { STEPS, CHAIN, JOB_STEP, projectSteps, detailParamsFor, DETAIL_PARAM_DEFAULTS } from './pipeline/steps.mjs';
import { createEgoAdapter } from './providers/ego-adapter.mjs';
import { validateRange, metricInteger, DETAIL_DATASETS } from './providers/echotik-detail.mjs';
import { createSeedream, computeSize, RATIOS, QUALITY_SIDE, SeedreamError } from './providers/seedream.mjs';
import { createLlm } from './providers/llm.mjs';
import { createImageHost } from './providers/image-host.mjs';
import { createAiSearch } from './providers/ai-search.mjs';
import { getApparelCategories, resolveCategoryLabels } from './domain/echotik-categories.mjs';
import { resolveTaxonomyForProject } from './domain/echotik-taxonomy-map.mjs';
import { categoryProfilesView } from './domain/category-profiles.mjs';
import { json, jsonBody, rawBody, parseMultipart, sendFile, serveStatic, HttpError, notFound, badRequest, contentDisposition, safeJoin } from './lib/http.mjs';
import { imageInfo } from './lib/image-info.mjs';
import { buildXlsx, zipFiles } from './lib/xlsx.mjs';
import { toCsv } from './lib/csv.mjs';
import { isLfsPointer, lfsHint, LFS_PULL } from './lib/lfs.mjs';
import { csvObjects } from './lib/csv.mjs';
import { heatOf, EVENT_KINDS as BRAND_EVENT_KINDS } from './domain/brand-catalog.mjs';
import { SEED_BRANDS, isTarget, DEFAULT_MEDIAN_THRESHOLD } from './domain/brands.mjs';
import { LEAD_POOL, DEFAULT_DISCOVER, CATEGORIES, categoryOf, thresholdFor, judgeLead, sortLeads, ageFit, rankLabel, libraryIndex } from './domain/brand-discovery.mjs';
import { AXES, RULERS, EXTRA, flatAxes, tagFromText, planFields, visionUserText, textSettled } from './domain/tagging.mjs';
import { createTaxonomyRegistry, editorView, templateTaxonomy, validateTaxonomy, parseTaxonomyInput, compileTaxonomy, summarize, TaxonomyError, GROUPS, ASK } from './domain/taxonomy.mjs';
import { profileFromScoredRows, describeLanguage, scoreProduct, TIER } from './domain/matching.mjs';
import { CROWDS, SCENES, STYLES, DRESS_CODES, ENVS, assignGrid } from './domain/grid.mjs';
import { ROUNDS, MATRIX_ROUNDS, MATRIX_BRAND, DEFAULT_PARAMS as FUNNEL_DEFAULTS, evaluateProduct, funnelSummary, funnelCoreOf } from './domain/funnel.mjs';
import { MATRIX_DEFAULTS, LANES, CHECKS, STATUS as MATRIX_STATUS, UNJUDGED } from './domain/matrix.mjs';
import { parseProductFile, normalizeProduct, EXCEL_ID_REASON } from './domain/products.mjs';
import { PRICING_DEFAULTS, TAIL_TIERS, pricingDecision, competitorStats } from './domain/pricing.mjs';
import { PROMPT_TEMPLATES, fusionDefaults, fusionReadiness, fusionFileName } from './domain/fusion.mjs';
import { buildDossier, complianceCheck, dossierXlsx, FORBIDDEN_RULES } from './domain/copywriting.mjs';

/** 变化 → 每款热度，键是「品牌 id|externalId」。 */
function brandHeatOf(events) {
  const out = new Map();
  const by = new Map();
  for (const e of events) { const k = `${e.brandId}|${e.externalId}`; if (!by.has(k)) by.set(k, []); by.get(k).push({ ...e, externalId: k }); }
  for (const [k, list] of by) out.set(k, heatOf(list).get(k));
  return out;
}

/** 读仓库里的数据文件：没有、或者还是 Git LFS 指针（主机没 git lfs pull），都报 400 说清楚该做什么。 */
function readRepoData(path) {
  if (!existsSync(path)) throw badRequest(`仓库里没有 ${basename(path)}（在主机的仓库目录运行 ${LFS_PULL}）`);
  const buffer = readFileSync(path);
  if (isLfsPointer(buffer)) throw badRequest(lfsHint(basename(path)));
  return buffer;
}
/** 上传的文件是 LFS 指针（例如从 GitHub 拿了“raw”指针）也拦下来。 */
function rejectPointer(buffer, name) {
  if (buffer && isLfsPointer(buffer)) throw badRequest(lfsHint(name || '上传的文件'));
}

export function createApp(config, overrides = {}) {
  const paths = {
    data: config.dataDir,
    assets: join(config.dataDir, 'assets'),
    uploads: join(config.dataDir, 'uploads'),
    generations: join(config.dataDir, 'generations'),
    covers: join(config.dataDir, 'covers'),
    public: join(APP_DIR, 'public'),
  };
  for (const dir of [paths.data, paths.assets, paths.uploads, paths.generations, paths.covers]) mkdirSync(dir, { recursive: true });

  const store = overrides.store || createStore(config.dbFile);
  const repo = createRepo(store);
  const accounts = createAccounts({ store, inviteCode: config.accessToken, trustLoopback: config.trustLoopback });
  const diag = createDiagLog(config.logDir);
  const notify = overrides.notify || createNotifier({ webhook: config.dingtalkWebhook, store });
  const llm = overrides.llm || createLlm(config.llm);
  const imageHost = overrides.imageHost || createImageHost({ ...config.imageHost, store });
  const aiSearch = overrides.aiSearch || createAiSearch(config.aiSearch || {});
  const seedream = overrides.seedream || createSeedream({ ...config.seedream, legacyFields: process.env.SEEDREAM_LEGACY_FIELDS === '1' });
  let monitor;
  const ego = overrides.ego || createEgoAdapter({
    command: config.ego.command, timeoutMs: config.ego.timeoutMs, echotikBase: config.echotik.base, disabled: config.ego.disabled,
    defaultSpace: `${config.ego.spacePrefix}-runtime`,
    profileForSpace: (name) => {
      const slug = (String(name).match(new RegExp(`^${config.ego.spacePrefix}u-([a-z0-9]+)-`)) || [])[1];
      return slug ? store.getUserBySlug(slug)?.egoProfileId || '' : '';
    },
    onOk: () => monitor?.noteOk(),
    onFailure: (action, error) => { if (/超时|找不到 ego-browser|ENOENT/.test(error.message)) monitor?.noteFailure(error.message); diag.log('ego-error', { action, error: error.message }, 'WARN'); },
  });

  const DEFAULT_GATES = { step3: 'manual', step4: 'manual', step5: 'manual' };
  const normalizeGates = (g, mode = '') => {
    if (mode === 'auto') return { step3: 'auto', step4: 'auto', step5: 'auto' };
    if (mode === 'gated') return { ...DEFAULT_GATES };
    const src = g && typeof g === 'object' ? g : {};
    return {
      step3: src.step3 === 'auto' ? 'auto' : 'manual',
      step4: src.step4 === 'auto' ? 'auto' : 'manual',
      step5: src.step5 === 'auto' ? 'auto' : 'manual',
    };
  };
  const projectGates = (project) => normalizeGates(project?.params?.workflowGates || DEFAULT_GATES);

  async function ensureStep3Analysis(project, { force = false } = {}) {
    const cur = project?.stepState?.reportAnalysis?.step3;
    if (cur && !force) return cur;
    const mData = repo.getMatrix(project.id);
    if (!mData || !mData.cells) return null;
    const matrix = { data: mData, rows: repo.listMatrixRows(project.id) };
    const products = repo.listProjectProducts(project.id, { included: null, limit: 100000 });
    const brands = repo.listBrands();
    const analysis = await generateStep3Analysis({ project, matrix, products, brands, llm });
    const prev = repo.getProject(project.id)?.stepState?.reportAnalysis || {};
    repo.setStepState(project.id, 'reportAnalysis', { ...prev, step3: analysis });
    return analysis;
  }

  async function ensureStep4Analysis(project, brandId = MATRIX_BRAND, { force = false } = {}) {
    const cur = project?.stepState?.reportAnalysis?.step4;
    if (cur && cur.brandId === brandId && !force) return cur;
    const { list, summary, selections } = loadEnrichedFunnel(project, brandId, { fullProduct: true });
    const products = repo.listProjectProducts(project.id, { included: null, limit: 100000 });
    const analysis = await generateStep4Analysis({ project, funnelRows: list, summary, selections, products, llm });
    const saved = { ...analysis, brandId };
    const prev = repo.getProject(project.id)?.stepState?.reportAnalysis || {};
    repo.setStepState(project.id, 'reportAnalysis', { ...prev, step4: saved });
    return saved;
  }

  function readCachedStep5Analysis(workdir) {
    const p = workdir ? join(workdir, 'ai_analysis.json') : '';
    if (!p || !existsSync(p)) return null;
    try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; }
  }

  async function ensureStep5Analysis(sel, { force = false } = {}) {
    const { workdir, input } = loadSelectionStep5Input(sel);
    const cached = readCachedStep5Analysis(workdir);
    if (cached && !force) return cached;
    const model = buildStep5Model(input);
    const analysis = await generateStep5Analysis({ model, llm });
    try { writeFileSync(join(workdir, 'ai_analysis.json'), JSON.stringify(analysis, null, 2), 'utf8'); } catch {}
    return analysis;
  }

  function enterStep5ForProducts(project, flow, productIds, actorName) {
    const at = new Date().toISOString();
    const prefix = project.params?.styleCodePrefix || 'QYFTK';
    const refById = new Map((repo.getMatrix(project.id)?.rows || []).map((r) => [String(r.id), r.refBrandId || '']));
    const selIds = [];
    for (const pid of productIds) {
      const existing = repo.getSelectionByProduct(project.id, pid);
      const sel = existing || repo.createSelection({
        projectId: project.id, productId: String(pid), brandId: refById.get(String(pid)) || '',
        createdBy: actorName, styleCodePrefix: prefix, notes: '流程审核通过入选',
      });
      if (sel && !selIds.includes(sel.id)) selIds.push(sel.id);
    }
    if (!selIds.length) {
      repo.setStepState(project.id, 'workflow12', {
        ...flow, status: 'blocked', stage: 'gate.step4', gate: 'step4',
        message: '未选中任何进入第 5 步的款，请至少勾选 1 款后再确认继续', updatedAt: at,
      });
      return null;
    }
    const queued = jobs.enqueue('selections.covers', {
      projectId: project.id, params: { workflow12: true, flowRunId: flow.runId }, createdBy: actorName, dedupe: true,
    });
    const nextFlow = {
      ...flow, status: 'running', stage: 'selections.covers', gate: '', phase: 'step5',
      selectionIds: selIds, selectionIdx: 0, jobId: queued.id,
      message: `已确认 ${selIds.length} 款进入第 5 步：补齐主图后开始竞品召回与 366 天核验`, updatedAt: at,
    };
    repo.setStepState(project.id, 'workflow12', nextFlow);
    return { flow: nextFlow, job: queued };
  }

  function advanceNextStep5OrGate(project, flow, actorName, justFinishedPricingId = '') {
    const at = new Date().toISOString();
    const selIds = Array.isArray(flow.selectionIds) && flow.selectionIds.length ? flow.selectionIds : repo.listSelections(project.id).map((s) => s.id);
    let idx = Math.max(0, Number(flow.selectionIdx) || 0);
    while (idx < selIds.length) {
      const sid = selIds[idx];
      const sel = repo.getSelection(sid);
      if (!sel) { idx += 1; continue; }
      const pricingDone = justFinishedPricingId === sid || Boolean(sel.competitors?.reports?.pricingHtml && findLatestPricingWorkdir(paths.data, sel));
      if (!pricingDone) {
        const existingRecall = findLatestRecallDir(paths.data, sid);
        const nextType = existingRecall ? 'competitors.pricing' : 'competitors.recall';
        const nextParams = existingRecall
          ? { selectionId: sid, recallDir: existingRecall, allowEgoClaim: true }
          : { selectionId: sid, allowEgoClaim: true };
        const queued = jobs.enqueue(nextType, { projectId: project.id, params: { workflow12: true, flowRunId: flow.runId, ...nextParams }, createdBy: actorName, dedupe: true });
        repo.setStepState(project.id, 'workflow12', {
          ...flow, status: 'running', stage: nextType, gate: '', phase: 'step5', selectionIds: selIds, selectionIdx: idx, jobId: queued.id,
          message: `第 5 步（${idx + 1}/${selIds.length} ${sel.styleCode}）：${existingRecall ? '复用召回，开始 366 天补数定价' : '多路召回竞品'}`, updatedAt: at,
        });
        return;
      }
      idx += 1;
    }
    // 全部所选款的第 5 步定价完成 → 检查第 5 步闸门
    const gates = normalizeGates(flow.gates || projectGates(project));
    if (gates.step5 === 'manual') {
      const pauseFlow = {
        ...flow, status: 'waiting_approval', stage: 'gate.step5', gate: 'step5', phase: 'step5',
        selectionIds: selIds, selectionIdx: selIds.length, jobId: flow.jobId || '',
        message: `第 5 步定价决策报告已全部生成（共 ${selIds.length} 款），请查看 C_max 并勾选 Go 的款进入第 6 步素材整理`, updatedAt: at,
      };
      repo.setStepState(project.id, 'workflow12', pauseFlow);
      notify(`【闸门 ③ 待确认】${project.name}：第 5 步 ${selIds.length} 款定价决策报告已生成，请打开工作台勾选 Go 款进入第 6 步。`);
      return;
    }
    advanceNextStep6(project, { ...flow, selectionIds: selIds, selectionIdx: 0, phase: 'step6' }, actorName);
  }

  function advanceNextStep6(project, flow, actorName, justFinishedAssetsId = '') {
    const at = new Date().toISOString();
    const selIds = Array.isArray(flow.selectionIds) ? flow.selectionIds : [];
    let idx = Math.max(0, Number(flow.selectionIdx) || 0);
    while (idx < selIds.length) {
      const sid = selIds[idx];
      const sel = repo.getSelection(sid);
      if (!sel) { idx += 1; continue; }
      const assets = repo.listAssets(sid);
      const assetsDone = justFinishedAssetsId === sid || (assets.some((a) => a.kind === 'tk_image' && a.localPath) && (assets.some((a) => ['link', 'video'].includes(a.kind)) || sel.status === 'assets-ready'));
      if (!assetsDone) {
        const queued = jobs.enqueue('assets.collect', { projectId: project.id, params: { workflow12: true, flowRunId: flow.runId, selectionIds: [sid] }, createdBy: actorName, dedupe: true });
        repo.setStepState(project.id, 'workflow12', {
          ...flow, status: 'running', stage: 'assets.collect', gate: '', phase: 'step6', selectionIds: selIds, selectionIdx: idx, jobId: queued.id,
          message: `第 6 步（${idx + 1}/${selIds.length} ${sel.styleCode}）：整理 TK 图片视频`, updatedAt: at,
        });
        return;
      }
      idx += 1;
    }
    repo.setStepState(project.id, 'workflow12', {
      ...flow, selectionIds: selIds, selectionIdx: selIds.length, status: 'done', stage: 'complete', gate: '', phase: 'done',
      message: `第 1～6 步全部完成（共 ${selIds.length} 款已完成竞品定价与 TK 素材整理）`, finishedAt: at, updatedAt: at,
    });
    store.event('WORKFLOW12_DONE', `第 1～6 步完成：${project.name}（${selIds.length} 款）`, { projectId: project.id, jobId: flow.jobId || '', actor: actorName });
  }

  const jobs = createJobRunner({
    store,
    lanes: { llm: 2, seedream: config.seedream.concurrency, browser: 1, python: 1, local: 2, web: 1 },
    onFinished(job) {
      if (!job) return;
      diag.log('job', { id: job.id, type: job.type, status: job.status, message: job.message, error: job.error }, job.status === 'failed' ? 'WARN' : 'INFO');
      if (job.status === 'blocked') notify(`任务停下等人处理：${job.title} —— ${job.message}`);
      if (job.params?.workflow12 && job.projectId) {
        const project = repo.getProject(job.projectId);
        const flow = project?.stepState?.workflow12;
        if (!flow || flow.runId !== job.params.flowRunId) return;
        const at = new Date().toISOString();
        if (job.status !== 'done') {
          const status = job.status === 'interrupted' ? 'blocked' : job.status;
          repo.setStepState(job.projectId, 'workflow12', {
            ...flow, status, stage: job.type, jobId: job.id,
            message: job.error || job.message || `「${job.title}」停下，处理后可以继续`, updatedAt: at,
          });
          return;
        }
        const reused = job.type === 'brand.prepare-language' && job.result?.reuseExisting;
        const target = flow.verifySelectionId;
        const full16 = Number(flow.toStep) >= 6 && !target;

        // 全项目第 1～6 步一键推进：1 品牌语言 → 2 榜单/筛选/封面/打标 → 3/4 矩阵与候选 → 补齐主图 → 逐款跑 5 竞品定价 + 6 素材整理
        if (full16) {
          const step12Next = reused ? 'matrix.build' : {
            'brand.prepare-language': 'echotik.collect',
            'echotik.collect': 'products.filter',
            'products.filter': 'products.covers',
            'products.covers': 'products.tag',
            'products.tag': 'matrix.build',
          }[job.type];
          const queueFlowJob = (nextType, nextParams, extraFlow = {}) => {
            const queued = jobs.enqueue(nextType, { projectId: job.projectId, params: { workflow12: true, flowRunId: flow.runId, ...nextParams }, createdBy: job.createdBy, dedupe: true });
            repo.setStepState(job.projectId, 'workflow12', {
              ...flow, ...extraFlow, status: 'running', stage: nextType, jobId: queued.id,
              message: extraFlow.message || `${job.title} 完成，继续：${queued.title}`, updatedAt: at,
            });
            return queued;
          };
          if (step12Next) {
            const params = {};
            if (step12Next === 'echotik.collect') Object.assign(params, {
              dateRange: Number(flow.echotik?.dateRange) || 90, perPage: Number(flow.echotik?.perPage) || 50,
              maxPages: Number(flow.echotik?.maxPages) || 20, chunk: Number(flow.echotik?.chunk) || 4,
              categoryId: flow.echotik?.categoryId || '842504',
            });
            if (step12Next === 'products.covers') params.ids = repo.listProjectProducts(job.projectId).map((p) => p.id);
            if (step12Next === 'products.tag') params.limit = 100000;
            queueFlowJob(step12Next, params);
            return;
          }
          if (job.type === 'matrix.build') {
            const gates = normalizeGates(flow.gates || projectGates(project));
            const eligible = Array.isArray(job.result?.eligible) ? job.result.eligible : [];
            const limit = Math.max(1, Number(project.params?.matrix?.listTarget) || 20);
            const defaultPids = eligible.length ? eligible.slice(0, limit) : repo.listSelections(job.projectId).map((s) => s.productId);
            if (!defaultPids.length) {
              repo.setStepState(job.projectId, 'workflow12', {
                ...flow, status: 'blocked', stage: 'matrix.build', jobId: job.id,
                message: '第 3～4 步矩阵筛选未产出可验证候选款，请先调整筛选阈值或手动加入打样名单后再继续', updatedAt: at,
              });
              return;
            }
            if (gates.step3 === 'manual') {
              repo.setStepState(job.projectId, 'workflow12', {
                ...flow, status: 'waiting_approval', stage: 'gate.step3', gate: 'step3', jobId: job.id,
                candidateProductIds: defaultPids,
                message: `第 3 步格子矩阵已完成（输出 ${defaultPids.length} 款候选），正在补齐 AI 深度分析，请查看报告并勾选进入第 4 步的款`, updatedAt: at,
              });
              ensureStep3Analysis(project, { force: true }).then(() => {
                const cur = repo.getProject(job.projectId)?.stepState?.workflow12;
                if (cur?.runId === flow.runId && cur.gate === 'step3') {
                  repo.setStepState(job.projectId, 'workflow12', {
                    ...cur, message: `第 3 步报告与 AI 深度分析已就绪（${defaultPids.length} 款候选），请查看报告并确认进入第 4 步`, updatedAt: new Date().toISOString(),
                  });
                }
              }).catch(() => {});
              notify(`【闸门 ① 待确认】${project.name}：第 3 步格子矩阵报告已生成（${defaultPids.length} 款候选），请到工作台查看报告并决定哪些进入第 4 步。`);
              return;
            }
            if (gates.step4 === 'manual') {
              repo.setStepState(job.projectId, 'workflow12', {
                ...flow, status: 'waiting_approval', stage: 'gate.step4', gate: 'step4', jobId: job.id,
                candidateProductIds: defaultPids,
                message: `第 4 步漏斗筛选已完成（${defaultPids.length} 款候选），正在补齐 AI 评审摘要，请查看打样报告并勾选进入第 5 步的款`, updatedAt: at,
              });
              ensureStep4Analysis(project, MATRIX_BRAND, { force: true }).then(() => {
                const cur = repo.getProject(job.projectId)?.stepState?.workflow12;
                if (cur?.runId === flow.runId && cur.gate === 'step4') {
                  repo.setStepState(job.projectId, 'workflow12', {
                    ...cur, message: `第 4 步打样报告与 AI 评审摘要已就绪（${defaultPids.length} 款），请勾选送进第 5 步查竞品的款`, updatedAt: new Date().toISOString(),
                  });
                }
              }).catch(() => {});
              notify(`【闸门 ② 待确认】${project.name}：第 4 步打样名单报告已生成（${defaultPids.length} 款），请到工作台勾选要查 366 天竞品的款。`);
              return;
            }
            // 闸门 ①② 均设为自动：后台顺手刷 AI 分析，主线直接进第 5 步
            ensureStep3Analysis(project, { force: true }).catch(() => {});
            ensureStep4Analysis(project, MATRIX_BRAND, { force: true }).catch(() => {});
            enterStep5ForProducts(project, flow, defaultPids, job.createdBy);
            return;
          }
          const selIds = Array.isArray(flow.selectionIds) && flow.selectionIds.length ? flow.selectionIds : repo.listSelections(job.projectId).map((s) => s.id);
          const idx = Math.max(0, Number(flow.selectionIdx) || 0);
          if (job.type === 'competitors.recall' && job.result?.outdir && selIds[idx]) {
            const sel = repo.getSelection(selIds[idx]);
            queueFlowJob('competitors.pricing', { selectionId: selIds[idx], recallDir: job.result.outdir, allowEgoClaim: true }, { selectionIds: selIds, selectionIdx: idx, recallDir: job.result.outdir, phase: 'step5', message: `第 5 步（${idx + 1}/${selIds.length} ${sel?.styleCode || ''}）：开始 366 天总销售额核验与定价报告` });
            return;
          }
          if (job.type === 'competitors.pricing') {
            const doneSid = String(job.params?.selectionId || selIds[idx] || '');
            const doneSel = doneSid ? repo.getSelection(doneSid) : null;
            if (doneSel) ensureStep5Analysis(doneSel, { force: true }).catch(() => {});
            advanceNextStep5OrGate(project, { ...flow, selectionIds: selIds, selectionIdx: idx, jobId: job.id }, job.createdBy, doneSid);
            return;
          }
          if (job.type === 'selections.covers') {
            advanceNextStep5OrGate(project, { ...flow, selectionIds: selIds, selectionIdx: 0, jobId: job.id }, job.createdBy);
            return;
          }
          if (job.type === 'assets.collect') {
            const doneSid = String(job.params?.selectionIds?.[0] || selIds[idx] || '');
            advanceNextStep6(project, { ...flow, selectionIds: selIds, selectionIdx: idx, jobId: job.id }, job.createdBy, doneSid);
            return;
          }
          advanceNextStep5OrGate(project, { ...flow, selectionIds: selIds, selectionIdx: idx, jobId: job.id }, job.createdBy);
          return;
        }

        const extra = target && {'products.tag':'matrix.build','matrix.build':'selections.covers','selections.covers':'competitors.recall','competitors.recall':'competitors.pricing','competitors.pricing':'assets.collect'}[job.type];
        if(target && job.type==='matrix.build' && !job.result?.eligible?.includes(repo.getSelection(target)?.productId)) {
          repo.setStepState(job.projectId,'workflow12',{...flow,status:'blocked',message:'目标款未进入本轮可验证名单，未改变人工审核状态',updatedAt:at}); return;
        }
        if(target && job.type==='assets.collect') {
          const pricing = flow.pricing || {};
          const ok = Boolean(pricing.complete);
          const doneMessage = ok
            ? `前六步完成：建议价 $${pricing.suggestPrice}；${job.result?.summary || '素材采集完成'}`
            : `素材任务结束；竞品年度清洗或定价未得到有效建议价，已保留结果待核查（${job.result?.summary || '素材采集完成'}）`;
          repo.setStepState(job.projectId,'workflow12',{...flow,status: ok ? 'done' : 'partial',stage: ok ? 'complete' : 'assets.collect',message: doneMessage,finishedAt:at,updatedAt:at});
          if (ok) store.event('WORKFLOW12_DONE', `前六步完成：${project.name}`, { projectId: job.projectId, jobId: job.id, actor: job.createdBy });
          return;
        }
        const next = reused ? (target ? 'matrix.build' : null) : extra || {
          'brand.prepare-language': 'echotik.collect',
          'echotik.collect': 'products.filter',
          'products.filter': 'products.covers',
          'products.covers': 'products.tag',
        }[job.type];
        if (next) {
          const params = { workflow12: true, flowRunId: flow.runId };
          if(target && extra) Object.assign(params,{selectionId:target,selectionIds:[target]});
          if (next === 'echotik.collect') Object.assign(params, {
            dateRange: Number(flow.echotik?.dateRange) || 90, perPage: Number(flow.echotik?.perPage) || 50,
            maxPages: Number(flow.echotik?.maxPages) || 20, chunk: Number(flow.echotik?.chunk) || 4,
            categoryId: flow.echotik?.categoryId || '842504',
          });
          if (next === 'products.covers') params.ids = repo.listProjectProducts(job.projectId).map((p) => p.id);
          if (next === 'products.tag') params.limit = 100000;
          if (next === 'competitors.recall' && flow.poolInput) params.poolInput = flow.poolInput;
          if (next === 'competitors.pricing') params.recallDir = job.result?.outdir || '';
          const queued = jobs.enqueue(next, { projectId: job.projectId, params, createdBy: job.createdBy, dedupe: true });
          repo.setStepState(job.projectId, 'workflow12', {
            ...flow, status: 'running', stage: next, jobId: queued.id,
            message: `${job.title} 完成，继续：${queued.title}`, updatedAt: at,
            ...(job.type === 'competitors.recall' && job.result?.outdir ? { recallDir: job.result.outdir } : {}),
            ...(job.type === 'competitors.pricing' ? {
              pricing: {
                complete: Boolean(job.result?.complete), suggestPrice: job.result?.suggestPrice ?? null, stats: job.result?.stats || null,
                workdir: job.result?.workdir || '', message: job.message || '',
              },
            } : {}),
          });
        } else if (job.type === 'products.tag' || reused) {
          const r = job.result || {};
          repo.setStepState(job.projectId, 'workflow12', {
            ...flow, status: 'done', stage: 'complete', jobId: job.id,
            message: reused
              ? `第 1、2 步已完成（复用项目已有数据：保留 ${r.kept} 款、已打标 ${r.tagged} 款，未重新采榜）`
              : '第 1、2 步已完成（已采榜、筛选、存封面并打标）',
            finishedAt: at, updatedAt: at,
          });
          store.event('WORKFLOW12_DONE', `第 1、2 步完成：${project.name}`, { projectId: job.projectId, jobId: job.id, actor: job.createdBy });
        }
        return;
      }
      if (job.status === 'done' && job.type === 'competitors.recall' && job.params?.autoPricing && job.projectId && job.result?.outdir) {
        jobs.enqueue('competitors.pricing', {
          projectId: job.projectId,
          params: {
            selectionId: job.params.selectionId,
            recallDir: job.result.outdir,
            paidIds: job.params.paidIds || [],
            verifyTkPdp: Boolean(job.params.verifyTkPdp),
            includeTkSearch: Boolean(job.params.includeTkSearch),
            allowEgoClaim: Boolean(job.params.allowEgoClaim),
          },
          createdBy: job.createdBy,
          dedupe: true,
        });
      }
      if (job.status === 'done' && job.params?.chain && CHAIN[job.type] && job.projectId) {
        const next = CHAIN[job.type];
        jobs.enqueue(next, { projectId: job.projectId, params: { chain: true, ...(job.params.selectionIds ? { selectionIds: job.params.selectionIds } : {}) }, createdBy: job.createdBy, title: undefined });
      }
    },
  });
  monitor = createMonitor({ ego, store, config, llm, seedream, jobs, imageHost });
  const taxonomies = overrides.taxonomies || createTaxonomyRegistry({ userDir: join(config.dataDir, 'taxonomies') });
  const projectTaxonomy = (project) => resolveTaxonomyForProject(project, taxonomies);
  const helpers = registerHandlers(jobs, { store, repo, config, ego, llm, seedream, imageHost, aiSearch, paths, notify, taxonomies, downloadImage: overrides.downloadImage, brandSites: overrides.brandSites, siteRank: overrides.siteRank });

  // ---------- SSE ----------
  const liveClients = new Set();
  store.subscribe((payload) => {
    if (!['job', 'event', 'project', 'selection', 'generation', 'brand', 'asset'].includes(payload.kind)) return;
    const chunk = `data: ${JSON.stringify(payload)}\n\n`;
    for (const res of liveClients) { try { res.write(chunk); } catch { liveClients.delete(res); } }
  });
  const ping = setInterval(() => { for (const res of liveClients) { try { res.write(': ping\n\n'); } catch { liveClients.delete(res); } } }, 20_000);
  ping.unref?.();

  // ---------- 路由 ----------
  const routes = [];
  const route = (method, path, handler, { admin = false, write = method !== 'GET' } = {}) => {
    const keys = [];
    const pattern = new RegExp(`^${path.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; })}$`);
    routes.push({ method, pattern, keys, handler, admin, write });
  };
  const actor = (ctx) => ctx.user?.username || (ctx.loopback ? 'host' : '');
  const need = (value, message = '不存在') => { if (!value) throw notFound(message); return value; };

  // ----- 健康、登录 -----
  route('GET', '/api/health', async (ctx) => {
    const anomalies = monitor.anomalies();
    return { ok: true, service: SERVICE_NAME, hostname: (await import('node:os')).hostname(), egoOk: monitor.egoOk, anomalies: anomalies.filter((a) => a.level !== 'INFO').length, jobsRunning: jobs.runningCount(), blocked: store.listJobs({ status: 'blocked', limit: 50 }).length, user: publicUser(ctx.user, config.ego.spacePrefix) };
  });
  route('GET', '/api/auth/status', (ctx) => ({ user: publicUser(ctx.user, config.ego.spacePrefix), accountsEnabled: accounts.enabled, inviteRequired: accounts.inviteRequired }), { write: false });
  route('POST', '/api/auth/register', async (ctx) => {
    const body = await jsonBody(ctx.req, 64 * 1024);
    const { user, first } = accounts.register(body);
    const { token } = accounts.login({ username: user.username, password: body.password });
    ctx.res.setHeader('set-cookie', sessionCookie(token));
    return { user: publicUser(user, config.ego.spacePrefix), first };
  }, { write: false });
  route('POST', '/api/auth/login', async (ctx) => {
    const body = await jsonBody(ctx.req);
    const { user, token } = accounts.login(body);
    ctx.res.setHeader('set-cookie', sessionCookie(token));
    return { user: publicUser(user, config.ego.spacePrefix) };
  }, { write: false });
  route('POST', '/api/auth/logout', (ctx) => {
    accounts.logout(cookieValue(ctx.req.headers.cookie, SESSION_COOKIE));
    ctx.res.setHeader('set-cookie', sessionCookie(''));
    return { ok: true };
  }, { write: false });
  route('PUT', '/api/me', async (ctx) => {
    if (!ctx.user) throw new HttpError(401, 'LOGIN_REQUIRED');
    const body = await jsonBody(ctx.req);
    return { user: publicUser(store.updateUser(ctx.user.id, { displayName: body.displayName ?? ctx.user.displayName, egoProfileId: body.egoProfileId ?? ctx.user.egoProfileId, egoProfileName: body.egoProfileName ?? ctx.user.egoProfileName }), config.ego.spacePrefix) };
  });
  route('POST', '/api/me/password', async (ctx) => {
    if (!ctx.user) throw new HttpError(401, 'LOGIN_REQUIRED');
    accounts.changePassword(ctx.user.id, await jsonBody(ctx.req));
    return { ok: true };
  });
  route('GET', '/api/users', () => ({ users: store.listUsers().map((u) => publicUser(u, config.ego.spacePrefix)) }), { admin: true });
  route('PUT', '/api/users/:id', async (ctx) => {
    const body = await jsonBody(ctx.req);
    const target = need(store.getUser(ctx.params.id), '账号不存在');
    if (target.id === ctx.user?.id && (body.disabled || body.role === 'member')) throw badRequest('不能停用自己或取消自己的管理员');
    if (body.newPassword) accounts.resetPassword(target.id, body.newPassword);
    return { user: publicUser(store.updateUser(target.id, { ...(body.role ? { role: body.role } : {}), ...('disabled' in body ? { disabled: body.disabled } : {}) }), config.ego.spacePrefix) };
  }, { admin: true });

  // ----- 配置、主机 -----
  route('GET', '/api/config', () => ({
    ...publicConfig(config),
    steps: STEPS, axes: AXES, rulers: RULERS, extra: EXTRA,
    taxonomies: taxonomies.list().map((t) => ({ id: t.id, name: t.name, aliases: t.aliases })), defaultTaxonomy: taxonomies.getDefault().id,
    grid: { crowds: CROWDS.map((c) => ({ key: c.key, en: c.en })), dressCodes: DRESS_CODES, envs: ENVS, scenes: SCENES, styles: STYLES },
    funnel: { rounds: ROUNDS, matrixRounds: MATRIX_ROUNDS, defaults: FUNNEL_DEFAULTS },
    matrix: { defaults: MATRIX_DEFAULTS, lanes: LANES, checks: CHECKS, status: MATRIX_STATUS, unjudged: UNJUDGED, brand: MATRIX_BRAND },
    categoryProfiles: categoryProfilesView(),
    pricing: { defaults: PRICING_DEFAULTS, tailTiers: TAIL_TIERS },
    seedreamOptions: { ratios: Object.keys(RATIOS), qualities: Object.keys(QUALITY_SIDE) },
    promptTemplates: Object.fromEntries(Object.entries(PROMPT_TEMPLATES).map(([k, v]) => [k, v.label])),
    forbiddenRules: FORBIDDEN_RULES, jobStatus: JOB_STATUS, medianThreshold: store.getSetting('brands:medianThreshold', DEFAULT_MEDIAN_THRESHOLD),
    echotikDetail: { defaults: DETAIL_PARAM_DEFAULTS, maxDays: config.echotik.detail.maxDays, batch: config.echotik.detail.batch, restMs: config.echotik.detail.restMs, targets: ['funnel', 'top', 'ids', 'selections'], datasets: DETAIL_DATASETS, statuses: ['complete', 'partial', 'not_collected', 'blocked_auth'] },
  }), { write: false });
  route('GET', '/api/echotik/categories', () => ({ categories: getApparelCategories() }), { write: false });
  route('GET', '/api/host/status', async (ctx) => {
    if (ctx.query.get('check') === '1') await monitor.checkEgo({ force: true });
    return monitor.status({ fresh: ctx.query.get('check') === '1' });
  }, { write: false });
  route('POST', '/api/host/ego/launch', async () => {
    const r = await monitor.launchEgo({ manual: true });
    if (!r.ok) throw badRequest(r.error);
    await new Promise((resolve) => setTimeout(resolve, 4000));
    await monitor.checkEgo({ force: true });
    return { ok: true, host: await monitor.status() };
  });
  route('POST', '/api/host/ego/check', async () => {
    const out = await ego.echotikCheck({ taskSpace: `${config.ego.spacePrefix}-echotik` });
    return out;
  });
  route('GET', '/api/host/ego/profiles', async () => ego.profiles(), { write: false });
  route('POST', '/api/host/restart', () => { const r = monitor.restart(); if (!r.ok) throw badRequest(r.error); return r; }, { admin: true });
  route('GET', '/api/diag/export', (ctx) => {
    const text = diag.exportBundle({ hours: Number(ctx.query.get('hours')) || 24, store });
    sendFile(ctx.res, 200, Buffer.from(text), { type: 'application/json; charset=utf-8', filename: `诊断包_${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.json`, fallback: 'diagnostics.json' });
    return undefined;
  }, { write: false });
  route('POST', '/api/diag/client', async (ctx) => { diag.log('client', { ...(await jsonBody(ctx.req, 64 * 1024)), user: actor(ctx) }, 'WARN'); return { ok: true }; }, { write: false });
  route('GET', '/api/events', (ctx) => ({ events: store.listEvents({ projectId: ctx.query.get('projectId') || '', limit: Number(ctx.query.get('limit')) || 100, level: ctx.query.get('level') || '' }) }), { write: false });

  // ----- 任务 -----
  route('GET', '/api/jobs', (ctx) => ({ jobs: store.listJobs({ projectId: ctx.query.get('projectId') || '', status: ctx.query.get('status') || '', type: ctx.query.get('type') || '', limit: Number(ctx.query.get('limit')) || 100 }) }), { write: false });
  route('GET', '/api/jobs/:id', (ctx) => ({ job: need(store.getJob(ctx.params.id)), logs: store.listJobLogs(ctx.params.id, { after: Number(ctx.query.get('after')) || 0, limit: 2000 }) }), { write: false });
  route('POST', '/api/jobs', async (ctx) => {
    const body = await jsonBody(ctx.req);
    if (!jobs.handlers.has(body.type)) throw badRequest(`未知任务类型 ${body.type}`);
    if (body.projectId) need(repo.getProject(body.projectId), '项目不存在');
    const job = jobs.enqueue(body.type, { projectId: body.projectId || '', params: { ...(body.params || {}), chain: Boolean(body.chain) }, createdBy: actor(ctx), dedupe: true });
    store.event('JOB_REQUESTED', `${job.title}${body.chain ? '（自动推进）' : ''}`, { projectId: body.projectId || '', jobId: job.id, actor: actor(ctx) });
    return { job };
  });
  route('POST', '/api/jobs/:id/cancel', (ctx) => ({ job: jobs.cancel(ctx.params.id) }));
  route('POST', '/api/jobs/:id/resume', (ctx) => ({ job: jobs.resume(ctx.params.id) }));

  // ----- 项目 -----
  const threshold = () => store.getSetting('brands:medianThreshold', DEFAULT_MEDIAN_THRESHOLD);
  route('GET', '/api/projects', () => ({
    projects: repo.listProjects().map((p) => ({ ...p, steps: projectSteps({ store, repo, project: p, threshold: threshold() }).map((s) => ({ no: s.no, key: s.key, title: s.title, state: s.state })) })),
  }), { write: false });
  route('POST', '/api/projects', async (ctx) => {
    const body = await jsonBody(ctx.req);
    const brandIds = Array.isArray(body.brandIds)
      ? body.brandIds
      : repo.listBrands().filter((b) => isTarget(b, threshold())).map((b) => b.id);
    const project = repo.createProject({ ...body, brandIds, params: { echotikDetail: { ...DETAIL_PARAM_DEFAULTS }, ...(body.params || {}) }, createdBy: actor(ctx) });
    store.event('PROJECT_CREATED', project.name, { projectId: project.id, actor: actor(ctx) });
    return { project };
  });
  route('GET', '/api/projects/:id', (ctx) => {
    const project = need(repo.getProject(ctx.params.id), '项目不存在');
    return { project: { ...project, params: { ...project.params, echotikDetail: detailParamsFor(project) } }, taxonomy: editorView(projectTaxonomy(project)), steps: projectSteps({ store, repo, project, threshold: threshold() }), brands: repo.listBrands().filter((b) => project.brandIds.includes(b.id)).map(brandSummary) };
  }, { write: false });
  route('PUT', '/api/projects/:id', async (ctx) => {
    need(repo.getProject(ctx.params.id), '项目不存在');
    const body = await jsonBody(ctx.req);
    const allowed = Object.fromEntries(Object.entries(body).filter(([k]) => ['name', 'category', 'notes', 'brandIds', 'params', 'status', 'stepState'].includes(k)));
    return { project: repo.updateProject(ctx.params.id, allowed) };
  });
  /** 一键流程启动器（默认 1～2 步；run-steps16 或 toStep=6 时自动从第 1 步跑到第 6 步）。 */
  async function startWorkflow(ctx, defaultToStep = 2) {
    const project = need(repo.getProject(ctx.params.id), '项目不存在');
    const tx = projectTaxonomy(project);
    if (!tx) throw badRequest('项目还没有可用的标签库：先去「标签库」创建或选择');
    const active = store.listJobs({ projectId: project.id, status: 'queued,running,blocked', limit: 200 }).find((j) => j.params?.workflow12);
    if (active) throw badRequest(`上一轮一键流程还停在「${active.title}」（${JOB_STATUS[active.status] || active.status}），请先处理、继续或取消它`);
    const fp = project.params?.filter || {};
    const topN = Math.max(1, Number(fp.topN) || 1000);
    const flowRunId = `wf_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const bodyForCat = await jsonBody(ctx.req);
    const categoryIds = Array.isArray(bodyForCat.echotikCategoryIds) && bodyForCat.echotikCategoryIds.length
      ? bodyForCat.echotikCategoryIds.map(String)
      : (Array.isArray(fp.echotikCategoryIds) && fp.echotikCategoryIds.length
        ? fp.echotikCategoryIds.map(String)
        : (fp.echotikCategoryId ? String(fp.echotikCategoryId).split(/[\s,]+/).filter(Boolean) : ['601152', '842504']));
    const echotik = {
      dateRange: Number(fp.window) || 90,
      perPage: 50,
      maxPages: Math.ceil(topN / 50),
      chunk: 4,
      categoryId: categoryIds.join(','),
      categoryIds,
      ...(fp.keyword ? { keyword: String(fp.keyword).trim() } : {}),
    };
    const verifySelectionId = ctx.query.get('verifySelectionId');
    if (verifySelectionId && repo.getSelection(verifySelectionId)?.projectId !== project.id) throw badRequest('目标款不属于该项目');
    const runBody = bodyForCat;
    if (Array.isArray(runBody.brandIds) && runBody.brandIds.length) {
      const validIds = runBody.brandIds.filter((id) => repo.getBrand(id));
      if (validIds.length) repo.updateProject(project.id, { brandIds: validIds });
    }
    const freshProject = repo.getProject(project.id);
    const skipBrandLanguage = Boolean(runBody.skipBrandLanguage ?? freshProject.params?.skipBrandLanguage);
    if (!(freshProject.brandIds || []).length && !skipBrandLanguage) {
      throw badRequest('项目还没选品牌：请去品牌库补齐该品类品牌，或在项目设置中开启「先跳过品牌语言，直接跑榜单」');
    }
    if (Array.isArray(runBody.echotikCategoryIds) && runBody.echotikCategoryIds.length) {
      const prevFilter = freshProject.params?.filter || {};
      repo.updateProject(project.id, {
        params: {
          ...(freshProject.params || {}),
          filter: { ...prevFilter, echotikCategoryIds: categoryIds, echotikCategoryLabel: resolveCategoryLabels(categoryIds).join(' / ') },
        },
      });
    }
    const toStep = Number(runBody.toStep || ctx.query.get('toStep') || defaultToStep) >= 6 ? 6 : 2;
    const gates = normalizeGates(runBody.gates || freshProject.params?.workflowGates || DEFAULT_GATES, runBody.mode || '');
    if (runBody.gates || runBody.mode) {
      repo.updateProject(project.id, { params: { ...(freshProject.params || {}), workflowGates: gates } });
    }
    const rawPoolInput = String(ctx.query.get('poolInput') || runBody.poolInput || '').trim();
    let poolInput = '';
    if (rawPoolInput) {
      poolInput = resolve(rawPoolInput);
      const dataRoot = resolve(paths.data);
      if (!poolInput.startsWith(dataRoot + sep) || !existsSync(poolInput)) throw badRequest('本地候选池文件不存在或不在项目 data 目录内');
    }
    const isAllAuto = gates.step3 === 'auto' && gates.step4 === 'auto' && gates.step5 === 'auto';
    const label = toStep >= 6 ? (isAllAuto ? '第 1～6 步（全自动）' : '第 1～6 步（报告闸门审核）') : '第 1～2 步';
    const startStage = skipBrandLanguage ? 'echotik.collect' : 'brand.prepare-language';
    const startMsg = skipBrandLanguage
      ? `启动（${label}）：跳过品牌语言，直接采集 EchoTik 榜单`
      : `启动（${label}）：检查/补齐品牌设计语言`;
    const base = { toStep, gates, verifySelectionId, runId: flowRunId, status: 'running', stage: startStage, gate: '', jobId: '', message: startMsg, echotik, ...(skipBrandLanguage ? { skipBrandLanguage: true } : {}), ...(poolInput ? { poolInput } : {}), startedAt: new Date().toISOString(), finishedAt: '', startedBy: actor(ctx) };
    repo.setStepState(project.id, 'workflow12', base);
    try {
      const job = skipBrandLanguage
        ? jobs.enqueue('echotik.collect', { projectId: project.id, params: { workflow12: true, flowRunId, ...echotik }, createdBy: actor(ctx), dedupe: true })
        : jobs.enqueue('brand.prepare-language', { projectId: project.id, params: { workflow12: true, flowRunId }, createdBy: actor(ctx), dedupe: true });
      repo.setStepState(project.id, 'workflow12', { ...base, jobId: job.id });
      store.event('WORKFLOW12_STARTED', `一键${label}：${project.name}${skipBrandLanguage ? '（跳过品牌语言）' : ''}`, { projectId: project.id, jobId: job.id, actor: actor(ctx) });
      return { flow: { ...base, jobId: job.id }, job };
    } catch (error) {
      repo.setStepState(project.id, 'workflow12', { ...base, status: 'failed', message: error.message, finishedAt: new Date().toISOString() });
      throw error;
    }
  }
  route('POST', '/api/projects/:id/run-steps12', (ctx) => startWorkflow(ctx, 2));
  route('POST', '/api/projects/:id/run-steps16', (ctx) => startWorkflow(ctx, 6));

  route('PUT', '/api/projects/:id/workflow/gates', async (ctx) => {
    const project = need(repo.getProject(ctx.params.id), '项目不存在');
    const body = await jsonBody(ctx.req);
    const gates = normalizeGates(body.gates || body, body.mode || '');
    repo.updateProject(project.id, { params: { ...(project.params || {}), workflowGates: gates } });
    const flow = project.stepState?.workflow12;
    if (flow) repo.setStepState(project.id, 'workflow12', { ...flow, gates, updatedAt: new Date().toISOString() });
    return { gates };
  });

  route('GET', '/api/projects/:id/workflow/gate-items', (ctx) => {
    const project = need(repo.getProject(ctx.params.id), '项目不存在');
    const flow = project.stepState?.workflow12 || null;
    const gate = ctx.query.get('gate') || flow?.gate || '';
    const gates = normalizeGates(flow?.gates || projectGates(project));
    if (!gate) return { flow, gates, gate: '', items: [] };
    const products = new Map(repo.listProjectProducts(project.id, { included: null, limit: 100000 }).map((p) => [String(p.id), p]));
    const brandNames = new Map(repo.listBrands().map((b) => [b.id, b.name]));
    const mrows = new Map(repo.listMatrixRows(project.id).map((r) => [String(r.id), r]));
    const sels = repo.listSelections(project.id);
    const selByPid = new Map(sels.map((s) => [String(s.productId), s]));

    if (gate === 'step3') {
      const ids = Array.isArray(flow?.candidateProductIds) && flow.candidateProductIds.length
        ? flow.candidateProductIds
        : [...mrows.values()].filter((r) => r.status === 'candidate').map((r) => String(r.id));
      const items = ids.map((pid) => {
        const p = products.get(String(pid)) || {};
        const m = mrows.get(String(pid)) || {};
        return {
          id: String(pid),
          title: p.cn_name || p.title || String(pid),
          url: p.url || '',
          cover_file: p.cover_file || '',
          cover_url: p.cover_url || '',
          price: p.price ?? null,
          gmv: m.gmv ?? p.gmv_30d ?? null,
          tag: m.fallback ? `兜底 #${m.fallback.rank}` : (m.quota ? `${m.quota}位` : '候选'),
          sub: `${brandNames.get(m.refBrandId) || m.lang?.best?.name || '—'} · lang_k=${m.langK || 0} · ${(m.cell3 || '').replaceAll('|', '·')}`,
          checked: true,
        };
      });
      return { flow, gates, gate, reportUrl: `/api/projects/${project.id}/step3/report`, xlsxUrl: `/api/projects/${project.id}/step3/export.xlsx`, aiAnalysis: project.stepState?.reportAnalysis?.step3 || null, items };
    }
    if (gate === 'step4') {
      const { list } = loadEnrichedFunnel(project, MATRIX_BRAND, { fullProduct: true });
      const allowed = Array.isArray(flow?.step3ApprovedIds) && flow.step3ApprovedIds.length ? new Set(flow.step3ApprovedIds.map(String)) : null;
      const kept = new Set(['稳妥款', '可做款', '待供应链审查', '保留']);
      const rows = list.filter((r) => (allowed ? allowed.has(String(r.productId)) : (kept.has(r.destination) || selByPid.has(String(r.productId)))));
      const items = rows.slice(0, 30).map((r) => {
        const p = r.product || products.get(String(r.productId)) || {};
        const sel = selByPid.get(String(r.productId));
        return {
          id: String(r.productId),
          code: sel?.styleCode || '',
          title: p.cn_name || p.title || String(r.productId),
          url: p.url || '',
          cover_file: p.cover_file || '',
          cover_url: p.cover_url || '',
          price: p.price ?? null,
          gmv: r.matrix?.gmv ?? p.gmv_30d ?? null,
          tag: r.destination,
          sub: `${r.matrix?.refBrand || '—'} · ${r.matrix?.element || '—'}${r.matrix?.fallback ? ' · 兜底' : ''}`,
          checked: true,
        };
      });
      return { flow, gates, gate, reportUrl: `/api/projects/${project.id}/step4/report?brandId=matrix`, xlsxUrl: `/api/projects/${project.id}/step4/export.xlsx?brandId=matrix`, aiAnalysis: project.stepState?.reportAnalysis?.step4 || null, items };
    }
    if (gate === 'step5') {
      const sids = Array.isArray(flow?.selectionIds) && flow.selectionIds.length ? flow.selectionIds : sels.map((s) => s.id);
      const items = sids.map((sid) => {
        const sel = repo.getSelection(sid);
        if (!sel) return null;
        const p = products.get(String(sel.productId)) || {};
        const wd = findLatestPricingWorkdir(paths.data, sel);
        const ai = readCachedStep5Analysis(wd);
        return {
          id: sel.id,
          code: sel.styleCode,
          title: p.cn_name || p.title || sel.styleCode,
          url: p.url || '',
          cover_file: p.cover_file || '',
          cover_url: p.cover_url || '',
          price: sel.pricing?.suggestedPrice ?? p.price ?? null,
          gmv: p.gmv_30d ?? null,
          tag: sel.pricing?.decision?.go === false ? 'No-Go' : sel.pricing?.decision?.go === true ? 'Go' : (wd ? '已出报告' : '待核验'),
          sub: `${sel.pricing?.suggestedPrice ? `建议价 $${sel.pricing.suggestedPrice}` : '待定'}${ai?.summary ? ` · ${ai.summary.slice(0, 48)}` : ''}`,
          reportUrl: wd ? `/api/selections/${sel.id}/pricing/report` : '',
          xlsxUrl: wd ? `/api/selections/${sel.id}/pricing/export.xlsx` : '',
          checked: sel.pricing?.decision?.go !== false,
        };
      }).filter(Boolean);
      return { flow, gates, gate, items };
    }
    return { flow, gates, gate, items: [] };
  }, { write: false });

  route('POST', '/api/projects/:id/workflow/approve', async (ctx) => {
    const project = need(repo.getProject(ctx.params.id), '项目不存在');
    const flow = project.stepState?.workflow12;
    if (!flow) throw badRequest('当前项目还没有启动流程');
    const body = await jsonBody(ctx.req);
    const gate = body.gate || flow.gate;
    if (!['step3', 'step4', 'step5'].includes(gate)) throw badRequest('无效的审核闸门');
    const gates = body.gates ? normalizeGates(body.gates) : normalizeGates(flow.gates || projectGates(project));
    if (body.gates) repo.updateProject(project.id, { params: { ...(project.params || {}), workflowGates: gates } });
    const hasExplicit = Array.isArray(body.approvedIds);
    const approvedIds = hasExplicit ? body.approvedIds.map(String).filter(Boolean) : [];
    const at = new Date().toISOString();
    const who = actor(ctx);

    if (gate === 'step3') {
      const pids = hasExplicit ? approvedIds : (flow.candidateProductIds || []);
      if (!pids.length) throw badRequest('请至少勾选 1 款进入第 4 步');
      const nextFlow = { ...flow, gates, step3ApprovedIds: pids, candidateProductIds: pids, updatedAt: at };
      if (gates.step4 === 'manual') {
        const paused = { ...nextFlow, status: 'waiting_approval', stage: 'gate.step4', gate: 'step4', message: `已确认 ${pids.length} 款进入第 4 步，正在生成第 4 步 AI 评审摘要，请查看打样报告并确认送进第 5 步的款` };
        repo.setStepState(project.id, 'workflow12', paused);
        ensureStep4Analysis(project, MATRIX_BRAND, { force: true }).then(() => {
          const cur = repo.getProject(project.id)?.stepState?.workflow12;
          if (cur?.runId === flow.runId && cur.gate === 'step4') {
            repo.setStepState(project.id, 'workflow12', { ...cur, message: `第 4 步打样报告与 AI 评审摘要已就绪（${pids.length} 款），请勾选送进第 5 步查竞品的款`, updatedAt: new Date().toISOString() });
          }
        }).catch(() => {});
        return { flow: paused };
      }
      ensureStep4Analysis(project, MATRIX_BRAND, { force: true }).catch(() => {});
      const started = enterStep5ForProducts(project, nextFlow, pids, who);
      return { flow: started?.flow || nextFlow, job: started?.job || null };
    }

    if (gate === 'step4') {
      const pids = hasExplicit ? approvedIds : (flow.step3ApprovedIds || flow.candidateProductIds || []);
      if (!pids.length) throw badRequest('请至少勾选 1 款进入第 5 步竞品定价');
      const started = enterStep5ForProducts(project, { ...flow, gates }, pids, who);
      return { flow: started?.flow || flow, job: started?.job || null };
    }

    if (gate === 'step5') {
      const sids = hasExplicit ? approvedIds : (flow.selectionIds || []);
      if (!sids.length) {
        const doneFlow = { ...flow, gates, status: 'done', stage: 'complete', gate: '', message: '第 5 步复核完成：本轮 0 款 Go，未进入第 6 步素材整理', finishedAt: at, updatedAt: at };
        repo.setStepState(project.id, 'workflow12', doneFlow);
        return { flow: doneFlow };
      }
      const nextFlow = { ...flow, gates, selectionIds: sids, selectionIdx: 0, phase: 'step6', gate: '', status: 'running', updatedAt: at };
      advanceNextStep6(project, nextFlow, who);
      return { flow: repo.getProject(project.id)?.stepState?.workflow12 || nextFlow };
    }
    return { flow };
  });

  // ----- 品类标签库 -----
  const usage = () => {
    const by = {};
    for (const p of repo.listProjects()) { const id = projectTaxonomy(p).id; (by[id] ||= []).push(p.name); }
    return by;
  };
  route('GET', '/api/taxonomies', () => {
    const used = usage();
    return { taxonomies: taxonomies.list().map((t) => ({ ...t, projects: used[t.id] || [] })), problems: taxonomies.problems(), defaultId: taxonomies.getDefault().id, groups: GROUPS, ask: ASK };
  }, { write: false });
  route('GET', '/api/taxonomies/template', (ctx) => {
    ctx.res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-disposition': contentDisposition('标签库模板.json') });
    ctx.res.end(`${JSON.stringify(templateTaxonomy(), null, 2)}\n`);
  }, { write: false });
  route('GET', '/api/taxonomies/:id', (ctx) => {
    const tx = need(taxonomies.get(ctx.params.id), '没有这个标签库');
    return { summary: { ...summarize(tx), overrides: Boolean(tx.overrides) }, raw: tx.raw, projects: usage()[tx.id] || [] };
  }, { write: false });
  route('GET', '/api/taxonomies/:id/download', (ctx) => {
    const tx = need(taxonomies.get(ctx.params.id), '没有这个标签库');
    ctx.res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-disposition': contentDisposition(`${tx.id}_${tx.name}_标签库.json`) });
    ctx.res.end(`${JSON.stringify(tx.raw, null, 2)}\n`);
  }, { write: false });
  /** 只检查不保存：上传前先看有没有问题，顺便用几个标题试打一下。 */
  route('POST', '/api/taxonomies/validate', async (ctx) => {
    const body = await jsonBody(ctx.req, 4 * 1024 * 1024);
    let json;
    try { json = parseTaxonomyInput(body.json ?? body.text); } catch (e) { return { ok: false, errors: e.errors || [e.message], warnings: [] }; }
    const { errors, warnings } = validateTaxonomy(json);
    const existing = json?.id ? taxonomies.get(json.id) : null;
    return { ok: !errors.length, errors, warnings, summary: errors.length ? null : summarize(compileTaxonomy(json, { source: 'user' })), replaces: existing ? { id: existing.id, name: existing.name, source: existing.source } : null };
  }, { write: false });
  route('POST', '/api/taxonomies', async (ctx) => {
    const body = await jsonBody(ctx.req, 4 * 1024 * 1024);
    try {
      const tx = taxonomies.save(body.json ?? body.text);
      store.event('TAXONOMY_SAVED', `${tx.name}（${tx.id}）`, { actor: actor(ctx) });
      return { summary: summarize(tx), warnings: tx.warnings };
    } catch (e) {
      if (e instanceof TaxonomyError) throw badRequest(e.message);
      throw e;
    }
  });
  route('DELETE', '/api/taxonomies/:id', (ctx) => {
    const r = taxonomies.remove(ctx.params.id);
    if (!r.removed) throw badRequest(r.builtin ? '内置标签库不能删（可以上传同 id 的库覆盖它）' : '没有这个标签库');
    store.event('TAXONOMY_REMOVED', ctx.params.id, { actor: actor(ctx) });
    return r;
  });
  /** 用一个标题试打：标题直接定下哪些轴、哪些要模型看、模型会收到什么。 */
  route('POST', '/api/taxonomies/:id/test', async (ctx) => {
    const tx = need(taxonomies.get(ctx.params.id), '没有这个标签库');
    const { title = '', description = '' } = await jsonBody(ctx.req, 256 * 1024);
    const text = tagFromText(title, description, tx);
    const fields = planFields(text, { tx });
    return {
      axes: tx.axisList.map((id) => ({ id, label: tx.axes[id].label, group: tx.axes[id].group, ask: tx.axes[id].ask, key: tx.keyOf[id], ...(text.all[id] || {}), settled: textSettled(text.all[id]), asked: fields.includes(tx.keyOf[id]) })),
      decorations: text.decorations, signatureWords: text.signatureWords, negativeWords: text.negativeWords,
      fields, userText: visionUserText({ title, description, text, fields, tx }),
    };
  }, { write: false });

  // ----- 品牌（步骤 1） -----
  const brandStats = () => repo.brandStats();
  function brandSummary(b, stats = brandStats()) {
    return { ...b, language: undefined, languageSummary: b.language?.affinity ? { source: b.language.source, sampleCount: b.language.sampleCount, text: describeLanguage(b.language), signatureValues: b.language.signatureValues, signatureWords: (b.language.signatureWords || []).slice(0, 10), dna: (b.language.classes?.dna || []).slice(0, 8) } : null, stats: stats[b.id] || { products: 0, tagged: 0, withImage: 0 }, target: isTarget(b, threshold()) };
  }
  route('GET', '/api/brands', () => {
    const stats = brandStats();
    const lastRun = {};
    for (const r of repo.listBrandRuns({ limit: 500 })) if (!lastRun[r.brandId]) lastRun[r.brandId] = r;
    // 汇总每个品牌最近一次 brand.* 任务状态：如果最新任务失败/阻塞，界面直接展示原因和「重试」按钮
    const lastJob = {};
    for (const j of store.listJobs({ limit: 120 })) {
      if (!/^brand\.(collect|tag|language|probe)$/.test(j.type || '')) continue;
      const ids = Array.isArray(j.params?.brandIds) ? j.params.brandIds : [];
      if (ids.length !== 1) continue;
      const bid = ids[0];
      if (!lastJob[bid]) lastJob[bid] = j;
    }
    return {
      brands: repo.listBrands().map((b) => {
        const j = lastJob[b.id];
        const lastError = j && ['failed', 'blocked', 'interrupted'].includes(j.status)
          ? { type: j.type, status: j.status, message: j.error || j.message || '执行失败', at: j.updatedAt || j.createdAt }
          : null;
        return { ...brandSummary(b, stats), lastRun: lastRun[b.id] || null, lastError };
      }),
      threshold: threshold(),
      monitor: monitorSettings(),
    };
  }, { write: false });

  // ----- 品牌官网：识别、采集、监控（步骤 1 前置） -----
  const MONITOR_DEFAULTS = { enabled: false, time: '09:30', scope: 'targets', tag: true, lastDate: '' };
  const monitorSettings = () => ({ ...MONITOR_DEFAULTS, ...store.getSetting('brands:monitor', {}) });
  /** 监控范围：目标品牌（按门槛或强制纳入）或全部没排除的品牌；都要有官网地址。 */
  function monitorBrandIds(cfg = monitorSettings()) {
    return repo.listBrands().filter((b) => b.url && b.status !== 'excluded' && (cfg.scope === 'all' || isTarget(b, threshold()))).map((b) => b.id);
  }
  const brandIdsFrom = (body) => {
    const ids = Array.isArray(body.brandIds) && body.brandIds.length ? body.brandIds : monitorBrandIds({ scope: body.scope || 'targets' });
    const valid = ids.filter((id) => repo.getBrand(id));
    if (!valid.length) throw badRequest('没有可采集的品牌：先导入种子品牌，或给品牌填官网地址');
    return valid;
  };
  route('POST', '/api/brands/probe', async (ctx) => {
    const body = await jsonBody(ctx.req);
    const job = jobs.enqueue('brand.probe', { params: { brandIds: brandIdsFrom(body) }, createdBy: actor(ctx), dedupe: true });
    return { job };
  });
  route('POST', '/api/brands/collect', async (ctx) => {
    const body = await jsonBody(ctx.req);
    const params = { brandIds: brandIdsFrom(body), tag: Boolean(body.tag), tagUntagged: Boolean(body.tagUntagged), bestSellers: body.bestSellers !== false, reprobe: Boolean(body.reprobe), ...(body.tagLimit ? { tagLimit: Number(body.tagLimit) } : {}) };
    const job = jobs.enqueue('brand.collect', { projectId: body.projectId || '', params, createdBy: actor(ctx), dedupe: true, title: `采集品牌官网：${params.brandIds.length === 1 ? repo.getBrand(params.brandIds[0]).name : `${params.brandIds.length} 个品牌`}` });
    return { job };
  });
  // ---------- 找新品牌 ----------
  const SOURCES = ['pool', 'model', 'paste', 'tavily', 'exa', 'online_llm'];
  const SOURCE_LABELS = { pool: '候选池', model: '大模型推荐', paste: '粘贴名单', tavily: 'Tavily 搜索', exa: 'Exa 同类发现', online_llm: 'Perplexity/豆包联网', perplexity: 'Perplexity 联网', ark: '豆包联网', bocha: '博查搜索' };
  const discoverSettings = () => {
    const saved = store.getSetting('brands:discover', {});
    return {
      ...DEFAULT_DISCOVER,
      ...saved,
      schedule: { ...DEFAULT_DISCOVER.schedule, ...(saved.schedule || {}) },
    };
  };
  const leadView = (l, cfg = discoverSettings(), t = threshold()) => {
    const category = l.info?.category || 'dresses';
    return { ...l, category, threshold: thresholdFor(category, { threshold: t, thresholds: cfg.thresholds }), ...judgeLead(l.info, { threshold: thresholdFor(category, { threshold: t, thresholds: cfg.thresholds }), minDresses: cfg.minDresses }), ageFit: ageFit(l.info.age, cfg), rankLabel: rankLabel(l.info.rank), canAdd: categoryOf(category).library };
  };
  const categoryList = (cfg = discoverSettings(), t = threshold()) => Object.entries(CATEGORIES).map(([key, c]) => ({ key, label: c.label, unit: c.unit, library: c.library, threshold: thresholdFor(key, { threshold: t, thresholds: cfg.thresholds }), defaultThreshold: c.threshold, pool: LEAD_POOL.filter((x) => x.category === key).length }));
  route('GET', '/api/brands/leads', () => {
    const cfg = discoverSettings();
    const t = threshold();
    return { leads: sortLeads(repo.listLeads().map((l) => leadView(l, cfg, t))), threshold: t, settings: cfg, categories: categoryList(cfg, t), poolSize: LEAD_POOL.length, llm: { configured: llm.configured, model: config.llm.model }, aiSearch: aiSearch.status() };
  });
  /** 找新品牌的设置：选的品类、各品类门槛、搜索词/对标品牌、以及定时巡检开关。 */
  route('PUT', '/api/brands/discover/settings', async (ctx) => {
    const body = await jsonBody(ctx.req);
    const cfg = discoverSettings();
    if (body.category != null) {
      if (body.category !== 'all' && !CATEGORIES[body.category]) throw badRequest('没有这个品类');
      cfg.category = body.category;
    }
    if (body.thresholds && typeof body.thresholds === 'object') {
      for (const [k, v] of Object.entries(body.thresholds)) {
        if (!CATEGORIES[k] || k === 'dresses') continue;
        if (v === null || v === '') delete cfg.thresholds[k];
        else if (Number(v) > 0) cfg.thresholds = { ...cfg.thresholds, [k]: Math.round(Number(v) * 100) / 100 };
      }
    }
    if (body.query != null) cfg.query = String(body.query).trim().slice(0, 300);
    if (body.seedBrands != null) cfg.seedBrands = String(body.seedBrands).trim().slice(0, 500);
    if (Array.isArray(body.sources)) cfg.sources = body.sources.filter((x) => SOURCES.includes(x) && x !== 'paste');
    if (body.schedule && typeof body.schedule === 'object') {
      const s = body.schedule;
      const time = s.time != null ? String(s.time) : cfg.schedule.time;
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw badRequest('定时时间要写成 HH:MM，例如 10:00');
      const intervalDays = Math.max(1, Math.min(90, Number(s.intervalDays) || cfg.schedule.intervalDays || 7));
      cfg.schedule = {
        ...cfg.schedule,
        enabled: s.enabled != null ? Boolean(s.enabled) : cfg.schedule.enabled,
        intervalDays,
        time,
      };
      store.event('BRAND_DISCOVER_SCHEDULE', `AI 找新品牌定时巡检${cfg.schedule.enabled ? `：每 ${intervalDays} 天 ${time}` : '已关闭'}`, { actor: actor(ctx) });
    }
    store.setSetting('brands:discover', cfg);
    return { settings: discoverSettings(), categories: categoryList(cfg), aiSearch: aiSearch.status() };
  });
  route('POST', '/api/brands/discover', async (ctx) => {
    const body = await jsonBody(ctx.req);
    const text = String(body.text || '').slice(0, 20_000);
    const sources = (Array.isArray(body.sources) ? body.sources : DEFAULT_DISCOVER.sources).filter((x) => SOURCES.includes(x) && (x !== 'paste' || text.trim()));
    if (!sources.length) throw badRequest('至少选一个候选来源（Tavily / Exa / Perplexity·豆包联网 / 候选池 / 大模型推荐 / 粘贴名单）');
    const ageMin = Math.max(14, Math.min(80, Number(body.ageMin) || DEFAULT_DISCOVER.ageMin));
    const ageMax = Math.max(ageMin + 1, Math.min(90, Number(body.ageMax) || DEFAULT_DISCOVER.ageMax));
    const category = body.category === 'all' || CATEGORIES[body.category] ? body.category : discoverSettings().category;
    const query = body.query != null ? String(body.query).trim().slice(0, 300) : discoverSettings().query;
    const seedBrands = body.seedBrands != null ? String(body.seedBrands).trim().slice(0, 500) : discoverSettings().seedBrands;
    const cfg = { ...discoverSettings(), sources, ageMin, ageMax, category, query, seedBrands, count: Math.max(5, Math.min(60, Number(body.count) || DEFAULT_DISCOVER.count)), browser: body.browser !== false };
    store.setSetting('brands:discover', cfg);
    const job = jobs.enqueue('brand.discover', { params: { ...cfg, text, recheck: Boolean(body.recheck), threshold: threshold() }, createdBy: actor(ctx), dedupe: true });
    return { job, settings: cfg };
  });
  route('PUT', '/api/brands/leads/:id', async (ctx) => {
    const lead = need(repo.getLead(ctx.params.id), '候选不存在');
    const { status } = await jsonBody(ctx.req);
    if (!['new', 'ignored'].includes(status)) throw badRequest('status 只能是 new 或 ignored');
    return { lead: leadView(repo.setLeadStatus(lead.id, status)) };
  });
  /** 候选加进品牌库：中位价用实测值（非美元按约数汇率折，没核到用大模型估计），被拦的带上类目页走浏览器路线；collect = 加完马上采集。 */
  route('POST', '/api/brands/leads/add', async (ctx) => {
    const body = await jsonBody(ctx.req);
    const cfg = discoverSettings();
    const added = [];
    const skipped = [];
    for (const id of Array.isArray(body.ids) ? body.ids : []) {
      const lead = repo.getLead(id);
      if (!lead || lead.status === 'added') continue;
      const lib = libraryIndex(repo.listBrands());
      if (!categoryOf(lead.info?.category).library) { skipped.push(`${lead.name}（${categoryOf(lead.info?.category).label}：品牌库目前只做女装）`); continue; }
      if (lib.has({ key: lead.key, name: lead.name })) { repo.setLeadStatus(lead.id, 'added', { brandId: lib.byName(lead.name)?.id || '' }); skipped.push(lead.name); continue; }
      const i = lead.info || {};
      const j = judgeLead(i, { threshold: thresholdFor(i.category, { threshold: threshold(), thresholds: cfg.thresholds }), minDresses: cfg.minDresses });
      const usd = (i.currency || 'USD') === 'USD';
      const median = j.medianUsd ?? i.priceGuess ?? null;
      const listing = i.route === 'browser' && i.listUrl ? { listUrl: i.listUrl, pageParam: '', pages: 1, scrolls: 12, ...(i.platform === 'shopify' ? { shopifyHandle: i.collection || 'dresses' } : {}) } : null;
      const brand = repo.upsertBrand({
        name: lead.name, url: lead.url, medianPrice: median, audience: i.audience || '', tier: i.family || '', status: 'candidate',
        source: `找新品牌（${(i.sources || [lead.source]).map((x) => SOURCE_LABELS[x] || x).join(' + ')}）`, notes: i.note || '',
        meta: {
          family: i.family || '', category: i.category || 'dresses', medianSource: j.medianUsd != null ? (usd ? 'site' : 'estimate') : median != null ? 'guess' : '',
          discover: { leadId: lead.id, age: i.age || null, rank: i.rank || null, dresses: i.dresses || 0, median: i.median ?? null, currency: i.currency || '', method: i.method || '', checkedAt: lead.checkedAt },
          ...(listing ? { site: { listing, listingManual: true } } : {}),
        },
      });
      repo.setLeadStatus(lead.id, 'added', { brandId: brand.id });
      added.push(brand);
    }
    if (added.length) store.event('BRANDS_DISCOVERED', `找新品牌：加入 ${added.length} 个（${added.map((b) => b.name).join('、')}）`, { actor: actor(ctx) });
    const job = body.collect && added.length ? jobs.enqueue('brand.collect', { projectId: body.projectId || '', params: { brandIds: added.map((b) => b.id), tag: monitorSettings().tag, bestSellers: true }, createdBy: actor(ctx), dedupe: true, title: `采集新加入的品牌官网：${added.length} 个` }) : null;
    return { added: added.map((b) => ({ id: b.id, name: b.name })), skipped, job };
  });
  route('GET', '/api/brands/monitor', (ctx) => {
    const days = Math.max(1, Math.min(180, Number(ctx.query.get('days')) || 14));
    const since = new Date(Date.now() - days * 86_400_000).toISOString();
    const kinds = String(ctx.query.get('kinds') || '').split(',').filter((k) => BRAND_EVENT_KINDS[k]);
    const brandId = ctx.query.get('brandId') || '';
    const events = repo.listBrandEvents({ brandId, since, kinds, limit: Number(ctx.query.get('limit')) || 300 });
    // 卖得动的款：这段时间里售罄 / 补货最多的（同一时间窗的全部变化算热度）
    const all = repo.listBrandEvents({ brandId, since, limit: 20000 });
    const heat = brandHeatOf(all);
    const byId = new Map(all.map((e) => [`${e.brandId}|${e.externalId}`, e]));
    const hot = [...heat].map(([key, h]) => ({ ...byId.get(key), heat: h })).filter((x) => x.heat.score > 0).sort((a, b) => b.heat.score - a.heat.score).slice(0, 30)
      .map(({ id, kind, detail, at, ...rest }) => rest);
    return { since, days, kinds: BRAND_EVENT_KINDS, events, hot, runs: repo.listBrandRuns({ brandId, limit: 40 }).map((r) => ({ ...r, brandName: repo.getBrand(r.brandId)?.name || '' })), settings: monitorSettings(), targets: monitorBrandIds().length };
  }, { write: false });
  route('PUT', '/api/brands/monitor', async (ctx) => {
    const body = await jsonBody(ctx.req);
    const cur = monitorSettings();
    const time = body.time != null ? String(body.time) : cur.time;
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw badRequest('时间要写成 HH:MM，例如 09:30');
    const next = { ...cur, enabled: body.enabled != null ? Boolean(body.enabled) : cur.enabled, time, scope: ['targets', 'all'].includes(body.scope) ? body.scope : cur.scope, tag: body.tag != null ? Boolean(body.tag) : cur.tag };
    // 改了时间、今天还没到点的，今天照样会跑
    if (body.time != null && body.time !== cur.time) next.lastDate = '';
    store.setSetting('brands:monitor', next);
    store.event('BRAND_MONITOR', `品牌官网监控${next.enabled ? `：每天 ${next.time}（${next.scope === 'all' ? '全部品牌' : '目标品牌'}）` : '已关闭'}`, { actor: actor(ctx) });
    return { settings: monitorSettings() };
  });
  route('PUT', '/api/brands/:id/site', async (ctx) => {
    const brand = need(repo.getBrand(ctx.params.id), '品牌不存在');
    const body = await jsonBody(ctx.req);
    const site = { ...(brand.meta?.site || {}) };
    if (body.clear) { delete site.manual; delete site.listingManual; }
    else if (body.listUrl != null) {
      // 浏览器路线：连衣裙类目页地址（翻页参数可选：page / p / 留空 = 只滚动加载）
      let url;
      try { url = new URL(String(body.listUrl).trim()); } catch { throw badRequest('类目页地址要是完整链接，例如 https://www.example.com/dresses'); }
      if (!/^https?:$/.test(url.protocol)) throw badRequest('类目页地址要是 http(s) 链接');
      const pageParam = String(body.pageParam ?? '').trim();
      if (pageParam && !/^[A-Za-z_][\w-]{0,20}$/.test(pageParam)) throw badRequest('翻页参数只填参数名，例如 page');
      Object.assign(site, { listing: { listUrl: url.toString(), pageParam, pages: Math.max(1, Math.min(60, Number(body.pages) || (pageParam ? 10 : 1))), scrolls: 8 }, listingManual: true, route: site.route === 'http' ? 'http' : 'browser' });
    } else {
      const handle = String(body.handle || '').trim().replace(/^.*\/collections\//, '').replace(/[/?#].*$/, '');
      if (!/^[a-z0-9][a-z0-9-]*$/i.test(handle)) throw badRequest('类目要填 Shopify 类目 handle，例如 dresses（官网类目页地址 /collections/ 后面那段）');
      Object.assign(site, { collection: { handle, title: body.title || handle, count: null }, manual: true });
    }
    repo.upsertBrand({ id: brand.id, meta: { ...(brand.meta || {}), site } });
    return { brand: brandSummary(repo.getBrand(brand.id)) };
  });
  route('GET', '/api/brands/:id/catalog', (ctx) => {
    const brand = need(repo.getBrand(ctx.params.id), '品牌不存在');
    const sort = ctx.query.get('sort') || 'rank';
    const list = repo.listBrandProducts(brand.id, { limit: 5000 }).filter((p) => ctx.query.get('all') === '1' || p.lastSeenAt);
    const heat = brandHeatOf(repo.listBrandEvents({ brandId: brand.id, since: new Date(Date.now() - 30 * 86_400_000).toISOString(), limit: 20000 }));
    const rows = list.map((p) => ({ ...p, tags: undefined, raw: undefined, heat: heat.get(`${brand.id}|${p.externalId}`) || null }));
    const by = {
      rank: (a, b) => (a.goneAt ? 1 : 0) - (b.goneAt ? 1 : 0) || (a.rank ?? 1e9) - (b.rank ?? 1e9) || (b.heat?.score || 0) - (a.heat?.score || 0),
      new: (a, b) => String(b.firstSeenAt).localeCompare(String(a.firstSeenAt)),
      hot: (a, b) => (b.heat?.score || 0) - (a.heat?.score || 0),
      price: (a, b) => (b.regularPrice ?? b.price ?? 0) - (a.regularPrice ?? a.price ?? 0),
    }[sort] || (() => 0);
    rows.sort(by);
    return { brand: brandSummary(brand), products: rows.slice(0, Number(ctx.query.get('limit')) || 120), total: rows.length };
  }, { write: false });
  route('PUT', '/api/brands/threshold', async (ctx) => { const { threshold: t } = await jsonBody(ctx.req); store.setSetting('brands:medianThreshold', Number(t) || DEFAULT_MEDIAN_THRESHOLD); return { threshold: threshold() }; });
  route('POST', '/api/brands/seed', (ctx) => {
    let added = 0;
    for (const s of SEED_BRANDS) {
      const existing = repo.getBrandByName(s.name);
      if (existing) { if (existing.medianPrice == null) repo.upsertBrand({ id: existing.id, medianPrice: s.medianPrice }); continue; }
      repo.upsertBrand({ name: s.name, url: s.url, medianPrice: s.medianPrice, audience: s.audience, tier: s.family, source: 'P5 brands.csv + brand-grid-mapping §3.4', meta: { code: s.code, family: s.family } });
      added += 1;
    }
    store.event('BRANDS_SEEDED', `导入 ${added} 个种子品牌`, { actor: actor(ctx) });
    return { added, total: repo.listBrands().length };
  });
  route('POST', '/api/brands', async (ctx) => ({ brand: repo.upsertBrand(await jsonBody(ctx.req)) }));
  route('PUT', '/api/brands/:id', async (ctx) => {
    need(repo.getBrand(ctx.params.id), '品牌不存在');
    const body = await jsonBody(ctx.req);
    const brand = repo.upsertBrand({ ...body, id: ctx.params.id });
    if (body.languagePatch && brand.language?.affinity) {
      const lang = { ...brand.language, ...Object.fromEntries(Object.entries(body.languagePatch).filter(([k]) => ['signatureWords', 'signatureValues', 'thresholds', 'weights', 'aBlockedLengths'].includes(k))) };
      repo.setBrandLanguage(brand.id, lang);
    }
    return { brand: brandSummary(repo.getBrand(ctx.params.id)) };
  });
  route('DELETE', '/api/brands/:id', (ctx) => { repo.deleteBrand(ctx.params.id); return { ok: true }; }, { admin: true });
  route('GET', '/api/brands/:id', (ctx) => {
    const brand = need(repo.getBrand(ctx.params.id), '品牌不存在');
    const products = repo.listBrandProducts(brand.id, { limit: Number(ctx.query.get('limit')) || 60, offset: Number(ctx.query.get('offset')) || 0 });
    return { brand: { ...brandSummary(brand), language: brand.language }, products };
  }, { write: false });
  route('POST', '/api/brands/import', async (ctx) => {
    const body = await readUpload(ctx);
    rejectPointer(body.file?.buffer, body.file?.filename);
    let text = body.file?.buffer.toString('utf8');
    let label = body.file?.filename;
    if (!text && body.fields.repoFile === 'p5') {
      text = readRepoData(join(config.repoDataDir, '1品牌设计语言', 'claude脚本', 'out', 'p5_brand_products.csv')).toString('utf8');
      label = 'p5_brand_products.csv';
    }
    if (!text) throw badRequest('请上传 CSV');
    const job = jobs.enqueue('brand.import', { params: { text, label }, createdBy: actor(ctx), title: `导入品牌商品：${label}` });
    return { job: { ...job, params: { label } } };
  });
  route('POST', '/api/brands/:id/language/import', async (ctx) => {
    const brand = need(repo.getBrand(ctx.params.id), '品牌不存在');
    const body = await readUpload(ctx);
    rejectPointer(body.file?.buffer, body.file?.filename);
    let text = body.file?.buffer.toString('utf8');
    if (!text && body.fields.repoFile === 'buddylove') {
      text = readRepoData(join(config.repoDataDir, '4把top1000的通过8轮漏斗完成产品筛选', 'BuddyLove匹配_1197款（按照2层筛选的结果）', 'BuddyLove匹配结果.csv')).toString('utf8');
    }
    if (!text) throw badRequest('请上传已打分的匹配结果 CSV（含 图案分/面料分/袖子分… 列）');
    const rows = csvObjects(text);
    const language = profileFromScoredRows(rows, { brand: brand.name });
    if (!Object.values(language.affinity).some((t) => Object.keys(t).length)) throw badRequest('CSV 里没有找到 图案分/面料分 等列');
    repo.setBrandLanguage(brand.id, language);
    store.event('BRAND_LANGUAGE_IMPORTED', `${brand.name}：从 ${rows.length} 行打分结果导入画像`, { actor: actor(ctx) });
    return { brand: brandSummary(repo.getBrand(brand.id)) };
  });

  // ----- 商品（步骤 2） -----
  route('POST', '/api/projects/:id/products/import', async (ctx) => {
    const project = need(repo.getProject(ctx.params.id), '项目不存在');
    const body = await readUpload(ctx);
    let file = body.file;
    if (!file && body.fields.repoFile) {
      const known = {
        buddylove: join(config.repoDataDir, '4把top1000的通过8轮漏斗完成产品筛选', 'BuddyLove匹配_1197款（按照2层筛选的结果）', 'BuddyLove匹配结果.csv'),
        echotik142: join(config.repoDataDir, '4把top1000的通过8轮漏斗完成产品筛选', 'BuddyLove匹配_1197款（按照2层筛选的结果）', 'EchoTik_142款采集.csv'),
        dress100: join(config.repoDataDir, '2Echotik的商品榜数据进行全量抓取', '专项竞店与echotik女装top店铺数据', 'echotik女装竞品店各类目top全量数据', 'EchoTik_女士连衣裙_Top100店铺全量数据.xlsx'),
      };
      const path = known[body.fields.repoFile];
      if (!path) throw badRequest('不认识这个仓库文件');
      file = { buffer: readRepoData(path), filename: basename(path) };
    }
    if (!file) throw badRequest('请上传 xlsx / csv / json');
    rejectPointer(file.buffer, file.filename);
    const parsed = parseProductFile(file.buffer, file.filename);
    const ids = [];
    let enriched = 0;
    let tagged = 0;
    store.transaction(() => {
      for (const item of parsed.items) {
        if (!item.enrichOnly) { repo.upsertProduct(item.product); ids.push(item.product.id); }
        else if (!repo.getProduct(item.product.id)) continue;
        if (item.tags && !repo.getProduct(item.product.id)?.tags?.axes) { repo.setProductTags(item.product.id, item.tags, 'imported'); tagged += 1; }
        const e = item.enrichment;
        if (e && (Object.keys(e.monthly || {}).length || Object.keys(e.reviews || {}).length)) { repo.mergeProductEnrichment(item.product.id, e); enriched += 1; }
      }
    });
    if (ids.length) repo.addProjectCandidates(project.id, ids);
    // 官方导出表：文件顺序就是榜单顺序，筛选和详情采集都按它排
    const ordered = parsed.kind === 'echotik-export';
    if (ordered && ids.length) repo.setCandidateListRanks(project.id, parsed.items.filter((i) => i.listRank != null).map((i) => [i.product.id, i.listRank]));
    const rejected = { count: parsed.rejectedCount || 0, roundedIds: parsed.roundedIds || 0, examples: (parsed.rejected || []).slice(0, 5), hint: parsed.roundedIds ? EXCEL_ID_REASON : '' };
    store.event('PRODUCTS_IMPORTED', `${file.filename}：${ids.length} 款${ordered ? '（官方导出，按文件顺序）' : ''}${tagged ? `（带标签 ${tagged}）` : ''}${enriched ? `，补月销/差评 ${enriched}` : ''}${rejected.count ? `，拒收 ${rejected.count} 行${rejected.roundedIds ? `（其中 ${rejected.roundedIds} 行商品 ID 被 Excel 存成了数字）` : ''}` : ''}`, { projectId: project.id, actor: actor(ctx), level: rejected.count ? 'WARN' : 'INFO' });
    // 封面图马上存到主机：Echotik 导出表里的封面链接导出后约 24 小时就失效
    const coverIds = ids.filter((id) => /^https?:\/\//i.test(repo.getProduct(id)?.cover_url || ''));
    const coversJob = coverIds.some((id) => !repo.getProduct(id).cover_file) ? jobs.enqueue('products.covers', { projectId: project.id, params: { ids: coverIds }, createdBy: actor(ctx) }) : null;
    let job = null;
    if (ids.length && body.fields.autoFilter !== '0') job = jobs.enqueue('products.filter', { projectId: project.id, params: { chain: body.fields.chain === '1' }, createdBy: actor(ctx) });
    return { kind: parsed.kind, ordered, imported: ids.length, tagged, enriched, rejected, job, coversJob };
  });
  route('GET', '/api/projects/:id/products', (ctx) => {
    const project = need(repo.getProject(ctx.params.id), '项目不存在');
    const included = ctx.query.get('included') === 'all' ? null : ctx.query.get('included') !== '0';
    let list = repo.listProjectProducts(project.id, { included, limit: 5000 });
    const q = (ctx.query.get('q') || '').toLowerCase();
    if (q) list = list.filter((p) => `${p.title} ${p.shop} ${p.id}`.toLowerCase().includes(q));
    const cell = ctx.query.get('cell');
    if (cell) list = list.filter((p) => p.grid?.cell === cell || `${p.grid?.style}|${p.grid?.scene}` === cell);
    const total = list.length;
    const offset = Number(ctx.query.get('offset')) || 0;
    const limit = Math.min(500, Number(ctx.query.get('limit')) || 100);
    const brandId = ctx.query.get('brandId') || '';
    const matches = brandId ? new Map(repo.listMatches(project.id, { brandId }).map((m) => [m.productId, m])) : null;
    return {
      total, counts: repo.countProjectProducts(project.id),
      products: list.slice(offset, offset + limit).map((p) => ({ ...compactProduct(p), rank: p.rank, listRank: p.listRank, included: p.included, filterReason: p.filterReason, match: matches?.get(p.id) ? { score: matches.get(p.id).score, tier: matches.get(p.id).tier } : null })),
    };
  }, { write: false });
  route('GET', '/api/products/:id', (ctx) => ({ product: need(repo.getProduct(ctx.params.id), '商品不存在') }), { write: false });
  route('PUT', '/api/products/:id/tags', async (ctx) => {
    const product = need(repo.getProduct(ctx.params.id), '商品不存在');
    const body = await jsonBody(ctx.req);
    const project = body.projectId ? repo.getProject(body.projectId) : null;
    const tx = taxonomies.resolve({ id: product.tags?.taxonomy || project?.params?.taxonomy, category: project?.category });
    const tags = { ...product.tags, taxonomy: tx.id, axes: { ...(product.tags.axes || {}) }, rulers: { ...(product.tags.rulers || {}), ...(body.rulers || {}) } };
    for (const [axis, value] of Object.entries(body.axes || {})) {
      const def = tx.axes[axis];
      if (!def || def.group !== 'axes') continue;
      if (!value) delete tags.axes[axis];
      else if (def.values.includes(value)) tags.axes[axis] = { value, conf: 1, source: 'manual' };
    }
    if ('sellingPoint3s' in body) tags.sellingPoint3s = body.sellingPoint3s;
    tags.review = (tags.review || []).filter((a) => !(a in (body.axes || {})));
    repo.setProductTags(product.id, tags, 'manual');
    return { product: repo.getProduct(product.id) };
  });
  route('PUT', '/api/products/:id/grid', async (ctx) => {
    const product = need(repo.getProduct(ctx.params.id), '商品不存在');
    const body = await jsonBody(ctx.req);
    const manual = Object.fromEntries(Object.entries(body).filter(([k, v]) => ['crowd', 'scene', 'style'].includes(k) && v));
    const auto = assignGrid(product);
    const style = manual.style ? STYLES.find((s) => s.code === manual.style) : null;
    const grid = { ...auto, ...manual, ...(style ? { styleName: style.name } : {}), manual };
    grid.cell = `${grid.crowd}|${grid.scene}`;
    repo.setProductGrid(product.id, grid);
    return { product: repo.getProduct(product.id) };
  });

  // ----- Echotik 详情页 UI 采集（步骤 2 第二段） -----
  const DETAIL_TARGETS = { funnel: '候选走到需求证据的款', top: '排名前 N 款', ids: '指定商品', selections: '打样名单' };
  function detailRangeFrom(project, start, end) {
    const def = detailParamsFor(project);
    try { return validateRange(start || def.start, end || def.end, { maxDays: config.echotik.detail.maxDays }); } catch (e) { throw badRequest(e.message); }
  }
  /** 采集对象 → 商品 ID（按项目排名；指定商品按给的顺序）。 */
  function detailTargetIds(project, target, body) {
    const ordered = () => repo.listProjectProducts(project.id, { included: null, limit: 100000 });
    if (target === 'funnel') {
      // 任一目标品牌在漏斗里走到第 5 轮「需求证据」（第 1–4 轮都通过，funnel.reached ≥ 5）：需求证据要用 2–5 月销量和差评
      const brands = new Set(project.brandIds || []);
      const reached = new Set(repo.listFunnel(project.id).filter((r) => (!brands.size || brands.has(r.brandId) || r.brandId === MATRIX_BRAND) && Number(r.reached) >= 5).map((r) => r.productId));
      if (!reached.size) throw badRequest('矩阵候选（或旧漏斗）里还没有走到第 5 轮「需求证据」的款：先在步骤 3 建矩阵，或者改选“排名前 N 款”/“指定商品”');
      return ordered().filter((p) => reached.has(p.id)).map((p) => p.id);
    }
    if (target === 'top') {
      const n = Math.max(1, Math.min(1000, Number(body.top) || 50));
      const kept = repo.listProjectProducts(project.id, { included: true, limit: n });
      return (kept.length ? kept : ordered()).slice(0, n).map((p) => p.id);
    }
    if (target === 'ids') {
      const ids = [...new Set((Array.isArray(body.ids) ? body.ids : String(body.ids || '').split(/[\s,，;；]+/)).map((x) => String(x).trim()).filter(Boolean))];
      if (!ids.length) throw badRequest('请填要采的商品 ID');
      const missing = ids.filter((id) => !repo.getProduct(id));
      if (missing.length) throw badRequest(`这些商品不在库里，先导入：${missing.slice(0, 5).join('、')}${missing.length > 5 ? ` 等 ${missing.length} 个` : ''}`);
      return ids;
    }
    if (target === 'selections') {
      const ids = repo.listSelections(project.id).map((s) => s.productId);
      if (!ids.length) throw badRequest('打样名单是空的');
      return ids;
    }
    throw badRequest(`采集对象只能是 ${Object.keys(DETAIL_TARGETS).join(' / ')}`);
  }
  const coverageRow = (c = {}) => ({
    statuses: Object.fromEntries(DETAIL_DATASETS.map((d) => [d, c[d]?.status || 'not_collected'])),
    collected: Object.fromEntries(DETAIL_DATASETS.map((d) => [d, c[d]?.collected ?? 0])),
    expected: Object.fromEntries(DETAIL_DATASETS.map((d) => [d, c[d]?.expected ?? null])),
    errors: Object.fromEntries(DETAIL_DATASETS.map((d) => [d, c[d]?.lastError || ''])),
    sortEvidence: c.reviews?.sortEvidence || '',
    checkedAt: DETAIL_DATASETS.map((d) => c[d]?.checkedAt || '').sort().at(-1) || '',
  });

  route('POST', '/api/projects/:id/echotik/detail', async (ctx) => {
    const project = need(repo.getProject(ctx.params.id), '项目不存在');
    const body = await jsonBody(ctx.req);
    const range = detailRangeFrom(project, body.start, body.end);
    const target = body.target || 'funnel';
    const ids = detailTargetIds(project, target, body);
    const state = repo.detailState(ids, range);
    const incomplete = ids.filter((id) => (state.get(id)?.complete.length || 0) < 3);
    const limit = body.limit ? Math.max(1, Math.min(1000, Number(body.limit) || 1)) : null;
    const chosen = limit ? incomplete.slice(0, limit) : incomplete.slice(0, 1000);
    if (!chosen.length) throw badRequest(`这 ${ids.length} 款在 ${range.start} 至 ${range.end} 的概览、每日销量和评论都已经采齐`);
    const hasSpace = body.spaceId != null && String(body.spaceId).trim() !== '';
    if (hasSpace && !Number.isInteger(Number(body.spaceId))) throw badRequest('Ego 任务空间编号要是整数（Ego Lite 里 listTaskSpaces 看到的 id）');
    const batch = Math.max(1, Math.min(50, Number(body.batch) || detailParamsFor(project).batch || config.echotik.detail.batch));
    const params = { target, start: range.start, end: range.end, ids: chosen, batch, ...(hasSpace ? { spaceId: Number(body.spaceId) } : {}), chain: body.chain !== false };
    const job = jobs.enqueue('echotik.detail', { projectId: project.id, params, createdBy: actor(ctx), total: chosen.length, dedupe: true, title: `Echotik 详情页采集：${DETAIL_TARGETS[target]} ${chosen.length} 款（${range.start} 至 ${range.end}）` });
    store.event('JOB_REQUESTED', `${job.title}${hasSpace ? `，Ego 空间 ${params.spaceId}` : ''}`, { projectId: project.id, jobId: job.id, actor: actor(ctx) });
    return { job: { ...job, params: { ...job.params, ids: undefined, idCount: chosen.length } }, range: { start: range.start, end: range.end, days: range.days }, targets: ids.length, alreadyComplete: ids.length - incomplete.length, queued: chosen.length };
  });

  route('GET', '/api/projects/:id/echotik/coverage', (ctx) => {
    const project = need(repo.getProject(ctx.params.id), '项目不存在');
    const range = detailRangeFrom(project, ctx.query.get('start'), ctx.query.get('end'));
    const products = repo.listProjectProducts(project.id, { included: null, limit: 100000 });
    const cov = repo.detailCoverage(products.map((p) => p.id), range);
    const counts = Object.fromEntries(DETAIL_DATASETS.map((d) => [d, { complete: 0, partial: 0, not_collected: 0, blocked_auth: 0 }]));
    const summary = { products: products.length, full: 0, partial: 0, notCollected: 0 };
    let rows = products.map((p) => {
      const row = { id: p.id, title: p.title, cover_url: p.cover_url, cover_file: p.cover_file, rank: p.rank, listRank: p.listRank, included: p.included, ...coverageRow(cov.get(p.id)) };
      for (const d of DETAIL_DATASETS) counts[d][row.statuses[d]] += 1;
      const values = Object.values(row.statuses);
      if (values.every((s) => s === 'complete')) { row.state = 'complete'; summary.full += 1; }
      else if (values.some((s) => s !== 'not_collected')) { row.state = 'partial'; summary.partial += 1; }
      else { row.state = 'not_collected'; summary.notCollected += 1; }
      return row;
    });
    const filter = ctx.query.get('filter') || 'all';
    if (filter === 'touched') rows = rows.filter((r) => r.state !== 'not_collected');
    else if (['complete', 'partial', 'not_collected'].includes(filter)) rows = rows.filter((r) => r.state === filter);
    const total = rows.length;
    const offset = Number(ctx.query.get('offset')) || 0;
    const limit = Math.min(2000, Number(ctx.query.get('limit')) || 500);
    const job = store.listJobs({ projectId: project.id, type: 'echotik.detail', limit: 1 })[0] || null;
    return {
      range: { start: range.start, end: range.end, days: range.days, label: range.label }, defaults: detailParamsFor(project), counts, summary, total, rows: rows.slice(offset, offset + limit),
      job: job && { id: job.id, status: job.status, title: job.title, progress: job.progress, total: job.total, message: job.message, error: job.error, createdAt: job.createdAt },
    };
  }, { write: false });

  route('GET', '/api/products/:id/detail', (ctx) => {
    const product = need(repo.getProduct(ctx.params.id), '商品不存在');
    const ranges = repo.listDetailRanges(product.id);
    const fallback = ranges[0] || DETAIL_PARAM_DEFAULTS;
    let range;
    try { range = validateRange(ctx.query.get('start') || fallback.start, ctx.query.get('end') || fallback.end, { maxDays: 3660 }); } catch (e) { throw badRequest(e.message); }
    const daily = repo.listDailySales(product.id, range);
    const cov = repo.detailCoverage([product.id], range).get(product.id);
    return {
      product: { ...compactProduct(product), detail: product.detail, rating: product.rating, reviews: product.reviews },
      range: { start: range.start, end: range.end, days: range.days }, ranges,
      overview: repo.getDetailOverview(product.id, range),
      daily, dailyTotal: daily.reduce((a, r) => a + (Number(r.units) || 0), 0),
      monthly: product.monthly, reviews: repo.listReviews(product.id), reviewStats: product.reviewStats,
      coverage: cov,
    };
  }, { write: false });

  route('GET', '/api/projects/:id/echotik/detail.xlsx', (ctx) => {
    const project = need(repo.getProject(ctx.params.id), '项目不存在');
    const range = detailRangeFrom(project, ctx.query.get('start'), ctx.query.get('end'));
    let products = repo.listProjectProducts(project.id, { included: null, limit: 100000 })
      .sort((a, b) => (a.listRank ?? a.rank ?? Infinity) - (b.listRank ?? b.rank ?? Infinity));
    const cov = repo.detailCoverage(products.map((p) => p.id), range);
    if (ctx.query.get('only') === 'touched') products = products.filter((p) => DETAIL_DATASETS.some((d) => cov.get(p.id)[d]));
    const order = (p) => p.listRank ?? p.rank ?? '';
    const sheet1 = [];
    const sheet2 = [];
    const sheet3 = [];
    const sheet4 = [];
    for (const p of products) {
      const c = cov.get(p.id);
      const st = (d) => c[d]?.status || 'not_collected';
      sheet1.push([order(p), p.id, p.title, p.shop, p.category, p.url || `${config.echotik.base}/products/${p.id}`, p.cover_url, st('detail_overview'), st('daily_sales'), c.daily_sales?.collected ?? 0, st('reviews'), c.reviews?.collected ?? 0, c.detail_overview?.lastError || '', c.daily_sales?.lastError || '', c.reviews?.lastError || '']);
      const o = repo.getDetailOverview(p.id, range);
      if (o) sheet2.push([order(p), p.id, range.start, range.end, o.sales ?? '', o.gmv ?? '', metricInteger(o.creators) ?? '', metricInteger(o.videos) ?? '', metricInteger(o.lives) ?? '', o.reviewCount ?? '', o.capturedAt]);
      for (const r of repo.listDailySales(p.id, range)) sheet3.push([order(p), p.id, r.date, r.units ?? '', r.capturedAt]);
      for (const r of repo.listReviews(p.id)) sheet4.push([order(p), p.id, r.position, r.rating ?? '', r.sku ?? '', r.time ?? '', r.text ?? '', r.media?.length ? JSON.stringify(r.media) : '', r.sortEvidence, r.capturedAt]);
    }
    const xlsx = buildXlsx([
      { name: '商品与覆盖', headers: ['导入顺序', '商品ID', '标题', '小店', '类目', '详情链接', '主图链接', '概览状态', '每日销量状态', '每日销量已采天数', '评论首页状态', '评论条数', '概览备注', '每日销量备注', '评论备注'], rows: sheet1, widths: [8, 22, 50, 20, 16, 40, 40, 12, 12, 10, 12, 8, 30, 30, 30] },
      { name: '区间概览', headers: ['导入顺序', '商品ID', '开始日期', '结束日期', '区间销量', '预估销售额', '新增达人数', '新增视频数', '新增直播数', '页面评论总数', '采集时间 UTC'], rows: sheet2, widths: [8, 22, 12, 12, 12, 24, 10, 10, 10, 12, 24] },
      { name: '每日销量', headers: ['导入顺序', '商品ID', '日期', '销量（件）', '采集时间 UTC'], rows: sheet3, widths: [8, 22, 12, 10, 24] },
      { name: '评论首页', headers: ['导入顺序', '商品ID', '页内顺序', '星级', '规格', '评论日期', '正文', '媒体链接', '排序证据', '采集时间 UTC'], rows: sheet4, widths: [8, 22, 8, 6, 20, 12, 80, 40, 18, 24] },
    ]);
    sendFile(ctx.res, 200, xlsx, { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', filename: `Echotik详情_${project.name}_${range.start}_${range.end}.xlsx`, fallback: 'echotik-detail.xlsx' });
  }, { write: false });

  // ----- 格子（步骤 3） -----
  route('GET', '/api/projects/:id/grid', (ctx) => {
    const project = need(repo.getProject(ctx.params.id), '项目不存在');
    const items = repo.listProjectProducts(project.id);
    const brandId = ctx.query.get('brandId') || '';
    const lang = new Map();
    for (const m of repo.listMatches(project.id, brandId ? { brandId } : {})) if (m.tier === TIER.A || m.tier === TIER.B) lang.set(m.productId, (lang.get(m.productId) || 0) + 1);
    const cells = {};
    const styleCells = {};
    const add = (map, key, p) => {
      const c = map[key] || (map[key] = { count: 0, gmv: 0, language: 0, languageGmv: 0 });
      c.count += 1; c.gmv += Number(p.gmv_30d) || 0;
      if (lang.has(p.id)) { c.language += 1; c.languageGmv += Number(p.gmv_30d) || 0; }
    };
    for (const p of items) {
      if (!p.grid?.cell) continue;
      add(cells, `${p.grid.crowd}|${p.grid.scene}`, p);
      add(styleCells, `${p.grid.style}|${p.grid.scene}`, p);
    }
    const matrix = repo.getMatrix(project.id);
    return { matrix, cells, styleCells, opportunities: project.stepState?.grid?.opportunities || [], styleOpportunities: project.stepState?.grid?.styleCells || [], gridded: items.filter((p) => p.grid?.cell).length, total: items.length };
  }, { write: false });
  // 矩阵里的款（落地图点格子/方块、机会格读数点一行时列出来）：按 T8 查，cell3 = 人群|场景|风格，cell2 = 人群|场景
  route('GET', '/api/projects/:id/matrix/rows', (ctx) => {
    const project = need(repo.getProject(ctx.params.id), '项目不存在');
    const q = (k) => ctx.query.get(k) || '';
    let rows = repo.listMatrixRows(project.id, { status: q('status'), cell3: q('cell3'), cell2: q('cell2') });
    if (q('style')) rows = rows.filter((r) => r.style === q('style'));
    const order = { candidate: 0, quota: 1, reserve: 2, out: 3, idle: 4, unjudged: 5, cut: 6, dropped: 7 };
    rows.sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9) || (a.pickRank || 1e9) - (b.pickRank || 1e9) || (b.gmv || 0) - (a.gmv || 0));
    const limit = Math.min(500, Number(q('limit')) || 120);
    return { total: rows.length, rows: rows.slice(0, limit).map((r) => ({ ...r, product: compactProduct(repo.getProduct(r.id) || { id: r.id }) })) };
  }, { write: false });

  // ----- 漏斗（步骤 4）与第 3/4 步报告导出 -----
  const QUOTA_ORDER = { 正式: 0, 探索: 1, 落选: 2 };
  const DEST_ORDER = { 稳妥款: 0, 可做款: 1, 待供应链审查: 2, 保留: 3, 观察池: 4, 淘汰: 5, 出局: 6 };
  const stampDate = () => new Date().toISOString().slice(0, 10);

  function loadMatrixBundle(projectId) {
    const data = repo.getMatrix(projectId);
    if (!data || !data.cells) throw badRequest('还没有建矩阵，请先在步骤 3 点「重建矩阵」');
    return { data, rows: repo.listMatrixRows(projectId) };
  }

  function loadBrandProductsMap(brandIds) {
    const map = new Map();
    for (const bid of new Set([...brandIds].filter(Boolean))) {
      map.set(bid, repo.listBrandProducts(bid));
    }
    return map;
  }

  function loadEnrichedFunnel(project, brandId, { destination = '', fullProduct = false } = {}) {
    const isMatrix = brandId === MATRIX_BRAND;
    const rows = repo.listFunnel(project.id, { brandId, destination });
    const all = destination ? repo.listFunnel(project.id, { brandId }) : rows;
    const matches = isMatrix ? new Map() : new Map(repo.listMatches(project.id, { brandId }).map((m) => [m.productId, m]));
    const mrows = isMatrix ? new Map(repo.listMatrixRows(project.id).map((r) => [r.id, r])) : new Map();
    const selections = repo.listSelections(project.id);
    const selByPid = new Map(selections.map((s) => [s.productId, s]));
    const brands = repo.listBrands();
    const brandNames = new Map(brands.map((b) => [b.id, b.name]));
    const list = rows.map((r) => {
      const p = repo.getProduct(r.productId);
      const m = mrows.get(r.productId);
      const mx = m ? { status: m.status, fallback: m.fallback || null, quota: m.quota || '', quotaNote: m.quotaNote || '', pick: m.pick || '', pickRank: m.pickRank || null, pickNote: m.pickNote || '', lane: m.lane || '', potential: Boolean(m.potential), langK: m.langK || 0, cell3: m.cell3 || '', element: m.element || '', listedDays: m.listedDays ?? null, lang: m.lang?.best ? { name: m.lang.best.name, tier: m.lang.best.tier, score: m.lang.best.score, elements: m.lang.best.elements } : null, styleRef: m.styleRef?.best ? { name: m.styleRef.best.name } : null, refBrandId: m.refBrandId || '', refBrand: brandNames.get(m.refBrandId) || '', gmv: m.gmv, gmvBasis: m.gmvBasis, conf: m.conf, low: m.low, gate: m.gate, reason: m.reason } : null;
      return { ...r, product: p ? (fullProduct ? p : compactProduct(p)) : null, match: matches.get(r.productId) || null, matrix: mx, selectionId: selByPid.get(r.productId)?.id || '' };
    }).sort((a, b) => (DEST_ORDER[a.destination] ?? 9) - (DEST_ORDER[b.destination] ?? 9) || (isMatrix ? (QUOTA_ORDER[a.matrix?.quota] ?? 9) - (QUOTA_ORDER[b.matrix?.quota] ?? 9) || (b.matrix?.langK || 0) - (a.matrix?.langK || 0) || (b.matrix?.gmv || 0) - (a.matrix?.gmv || 0) : (b.match?.score || 0) - (a.match?.score || 0)));
    return { list, summary: funnelSummary(all, isMatrix ? MATRIX_ROUNDS : ROUNDS), selections, brands, isMatrix };
  }

  route('POST', '/api/projects/:id/step3/analyze', async (ctx) => {
    const project = need(repo.getProject(ctx.params.id), '项目不存在');
    loadMatrixBundle(project.id);
    const analysis = await ensureStep3Analysis(project, { force: true });
    return { analysis };
  });

  route('GET', '/api/projects/:id/step3/report', (ctx) => {
    const project = need(repo.getProject(ctx.params.id), '项目不存在');
    const matrix = loadMatrixBundle(project.id);
    const products = repo.listProjectProducts(project.id, { included: null, limit: 100000 });
    const brands = repo.listBrands();
    const refBrandIds = matrix.rows.map((r) => r.refBrandId || r.lang?.best?.brandId).filter(Boolean);
    const brandProductsById = loadBrandProductsMap(refBrandIds);
    const aiAnalysis = project.stepState?.reportAnalysis?.step3 || null;
    const { html } = buildStep3GridReport({ project, matrix, products, brands, brandProductsById, dataDir: paths.data, aiAnalysis });
    const download = ctx.query.get('download') === '1';
    sendFile(ctx.res, 200, Buffer.from(html, 'utf8'), {
      type: 'text/html; charset=utf-8',
      filename: download ? `${project.name}_第3步格子矩阵报告_${stampDate()}.html` : '',
      fallback: `step3-grid-report-${stampDate()}.html`,
    });
  }, { write: false });

  route('GET', '/api/projects/:id/step3/export.xlsx', (ctx) => {
    const project = need(repo.getProject(ctx.params.id), '项目不存在');
    const matrix = loadMatrixBundle(project.id);
    const products = repo.listProjectProducts(project.id, { included: null, limit: 100000 });
    const brands = repo.listBrands();
    const xlsx = buildStep3Xlsx({ project, matrix, products, brands });
    sendFile(ctx.res, 200, xlsx, {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      filename: `${project.name}_第3步格子矩阵_${stampDate()}.xlsx`,
      fallback: `step3-grid-${stampDate()}.xlsx`,
    });
  }, { write: false });

  route('POST', '/api/projects/:id/step4/analyze', async (ctx) => {
    const project = need(repo.getProject(ctx.params.id), '项目不存在');
    const brandId = ctx.query.get('brandId') || MATRIX_BRAND;
    const analysis = await ensureStep4Analysis(project, brandId, { force: true });
    return { analysis };
  });

  route('GET', '/api/projects/:id/step4/report', (ctx) => {
    const project = need(repo.getProject(ctx.params.id), '项目不存在');
    const brandId = ctx.query.get('brandId') || MATRIX_BRAND;
    const { list, summary, selections, brands, isMatrix } = loadEnrichedFunnel(project, brandId, { fullProduct: true });
    const mData = repo.getMatrix(project.id);
    const matrix = mData ? { data: mData, rows: repo.listMatrixRows(project.id) } : null;
    const products = repo.listProjectProducts(project.id, { included: null, limit: 100000 });
    const refIds = list.map((r) => r.matrix?.refBrandId).filter(Boolean);
    if (!isMatrix) refIds.push(brandId);
    const brandProductsById = loadBrandProductsMap(refIds);
    const cached4 = project.stepState?.reportAnalysis?.step4 || null;
    const aiAnalysis = cached4 && (!cached4.brandId || cached4.brandId === brandId) ? cached4 : null;
    const { html } = buildStep4FunnelReport({ project, matrix, funnelRows: list, summary, selections, products, brands, brandProductsById, brandId, dataDir: paths.data, aiAnalysis });
    const download = ctx.query.get('download') === '1';
    sendFile(ctx.res, 200, Buffer.from(html, 'utf8'), {
      type: 'text/html; charset=utf-8',
      filename: download ? `${project.name}_第4步漏斗与打样名单报告_${stampDate()}.html` : '',
      fallback: `step4-funnel-report-${stampDate()}.html`,
    });
  }, { write: false });

  route('GET', '/api/projects/:id/step4/export.xlsx', (ctx) => {
    const project = need(repo.getProject(ctx.params.id), '项目不存在');
    const brandId = ctx.query.get('brandId') || MATRIX_BRAND;
    const { list, summary, selections, brands } = loadEnrichedFunnel(project, brandId, { fullProduct: true });
    const products = repo.listProjectProducts(project.id, { included: null, limit: 100000 });
    const xlsx = buildStep4Xlsx({ project, funnelRows: list, summary, selections, products, brands });
    sendFile(ctx.res, 200, xlsx, {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      filename: `${project.name}_第4步漏斗与打样名单_${stampDate()}.xlsx`,
      fallback: `step4-funnel-${stampDate()}.xlsx`,
    });
  }, { write: false });

  route('GET', '/api/projects/:id/funnel', (ctx) => {
    const project = need(repo.getProject(ctx.params.id), '项目不存在');
    const brandId = ctx.query.get('brandId') || MATRIX_BRAND;
    const { list, summary, isMatrix } = loadEnrichedFunnel(project, brandId, { destination: ctx.query.get('destination') || '' });
    const limit = Math.min(1000, Number(ctx.query.get('limit')) || 300);
    return { brandId, matrix: isMatrix ? { version: repo.getMatrix(project.id)?.version || '', summary: project.stepState?.matrix?.summary || null } : null, summary, total: list.length, rows: list.slice(0, limit), byBrand: project.stepState?.funnel?.summaries || {} };
  }, { write: false });
  route('PUT', '/api/projects/:id/funnel/:brandId/:productId', async (ctx) => {
    const project = need(repo.getProject(ctx.params.id), '项目不存在');
    const isMatrix = ctx.params.brandId === MATRIX_BRAND;
    const product = need(repo.getProduct(ctx.params.productId), '商品不存在');
    const row = isMatrix ? need(repo.getMatrixRow(project.id, product.id), '矩阵里没有这款：先在步骤 3 建矩阵') : null;
    const brand = isMatrix ? (repo.getBrand(row.refBrandId) || { id: MATRIX_BRAND, name: '', language: null }) : need(repo.getBrand(ctx.params.brandId), '品牌不存在');
    const body = await jsonBody(ctx.req);
    const current = repo.getFunnel(project.id, isMatrix ? MATRIX_BRAND : brand.id, product.id);
    const manual = { ...(current?.manual || {}) };
    if (body.round) {
      if (body.clear) delete manual[body.round];
      else manual[body.round] = { ...(manual[body.round] || {}), ...(body.result ? { result: body.result } : {}), ...(body.checks ? { checks: { ...(manual[body.round]?.checks || {}), ...body.checks } } : {}), note: body.note ?? manual[body.round]?.note ?? '', by: actor(ctx), at: new Date().toISOString() };
    }
    const match = brand.language ? scoreProduct(product.tags, brand.language) : {};
    const input = { product, tags: product.tags, grid: product.grid, match, brand: { name: brand.name, medianPrice: brand.medianPrice }, manual, monthly: product.monthly, reviews: product.reviewStats, coreAxes: funnelCoreOf(projectTaxonomy(project)) };
    // 矩阵：名单里的款、或人工在第 1 轮放行的非名单款，才往下走验证前筛选；撤销放行的回到矩阵里的结论
    const res = !isMatrix ? evaluateProduct(input, project.params.funnel || {})
      : row.status === 'candidate' || manual.candidate?.result === 'pass' ? evaluateProduct({ ...input, matrix: row }, project.params.funnel || {})
        : { rounds: [{ key: 'candidate', no: 1, name: MATRIX_ROUNDS[0].name, result: ['quota', 'reserve'].includes(row.status) ? 'pool' : 'fail', reason: row.reason || row.status }], reached: 1, destination: ['quota', 'reserve'].includes(row.status) ? '观察池' : '出局', reason: row.reason || row.status };
    const key = isMatrix ? MATRIX_BRAND : brand.id;
    repo.saveFunnel(project.id, key, product.id, res, manual);
    store.event('FUNNEL_MANUAL', `${product.id} ${body.round || ''} → ${res.destination}`, { projectId: project.id, actor: actor(ctx) });
    return { funnel: repo.getFunnel(project.id, key, product.id), match };
  });

  // ----- 打样名单（步骤 5–8） -----
  route('GET', '/api/projects/:id/selections', (ctx) => {
    const project = need(repo.getProject(ctx.params.id), '项目不存在');
    return {
      selections: repo.listSelections(project.id).map((s) => {
        const p = repo.getProduct(s.productId);
        const generations = repo.listGenerations({ selectionId: s.id });
        return { ...s, product: p && compactProduct(p), brandName: repo.getBrand(s.brandId)?.name || '', readiness: fusionReadiness({ generations, brandRefs: s.fusion?.brandRefs || [] }), assetCount: repo.listAssets(s.id).length, finalImage: generations.find((g) => g.isFinal && g.status === 'done')?.id || '' };
      }),
    };
  }, { write: false });
  route('POST', '/api/projects/:id/selections', async (ctx) => {
    const project = need(repo.getProject(ctx.params.id), '项目不存在');
    const body = await jsonBody(ctx.req);
    const ids = body.productIds || [body.productId];
    const created = [];
    for (const productId of ids.filter(Boolean)) {
      need(repo.getProduct(productId), `商品 ${productId} 不存在`);
      // 从矩阵候选加入的：参照品牌 = 矩阵里这款的语言层/款式层命中品牌，或这一格 T9 里款最多的品牌
      const brandId = body.brandId === MATRIX_BRAND ? (repo.getMatrixRow(project.id, productId)?.refBrandId || '') : (body.brandId || '');
      created.push(repo.createSelection({ projectId: project.id, productId, brandId, createdBy: actor(ctx), styleCodePrefix: project.params.styleCodePrefix || 'QYFTK', notes: body.notes || '' }));
    }
    store.event('SELECTION_ADDED', `加入打样名单 ${created.map((s) => s.styleCode).join('、')}`, { projectId: project.id, actor: actor(ctx) });
    return { selections: created };
  });
  route('GET', '/api/selections/:id', (ctx) => {
    const context = need(selectionContext(repo, ctx.params.id, taxonomies), '打样名单里没有这款');
    const generations = repo.listGenerations({ selectionId: ctx.params.id });
    const assets = repo.listAssets(ctx.params.id);
    // 已保存的档案：自动字段和 TK 评论（采到详情页评论后补空白项，人工改过的不动）按最新数据重算
    const rebuilt = context.selection.copy?.dossier ? buildDossier({ ...context, existing: context.selection.copy.dossier }) : null;
    const dossier = rebuilt ? { ...context.selection.copy.dossier, auto: rebuilt.auto, reviews: rebuilt.reviews } : buildDossier(context);
    const pricingWorkdir = findLatestPricingWorkdir(paths.data, context.selection);
    let pricingExports = null;
    if (pricingWorkdir) {
      try {
        const lw = JSON.parse(readFileSync(join(pricingWorkdir, 'longwindow.json'), 'utf8'));
        const rows = lw.rows || [];
        const tkPdpPath = join(pricingWorkdir, 'tk_pdp.json');
        const tkPdpCount = existsSync(tkPdpPath) ? Object.keys(JSON.parse(readFileSync(tkPdpPath, 'utf8')) || {}).length : 0;
        const paidPath = join(pricingWorkdir, 'paid_ids.json');
        const paidIds = existsSync(paidPath) ? JSON.parse(readFileSync(paidPath, 'utf8')) : (context.selection.pricing?.paidIds || []);
        pricingExports = {
          available: true,
          workdir: pricingWorkdir,
          n: rows.length,
          window: lw.window_366d || null,
          baseDate: lw.base_date || '',
          shippingMeasured: rows.filter((r) => r.ship_amount != null).length,
          skipped: (lw.skipped_candidates || []).length,
          tkVerifiedCount: tkPdpCount,
          paidIds,
          hasPricingReport: existsSync(join(pricingWorkdir, 'pricing_report.html')),
          hasFunnelVisual: existsSync(join(pricingWorkdir, 'funnel_visual.html')),
        };
      } catch {}
    }
    return {
      ...context, brand: { ...context.brand, language: undefined, languageText: describeLanguage(context.brand.language || {}) },
      assets, generations, dossier, pricingExports, copyMeta: { source: context.selection.copy?.source || '', warnings: context.selection.copy?.warnings || [], generatedAt: context.selection.copy?.generatedAt || '' },
      readiness: fusionReadiness({ generations, brandRefs: context.brandRefs }),
      fusionDefaults: fusionDefaults(context),
    };
  }, { write: false });
  route('PUT', '/api/selections/:id', async (ctx) => {
    const sel = need(repo.getSelection(ctx.params.id), '打样名单里没有这款');
    const body = await jsonBody(ctx.req);
    const patch = {};
    for (const k of ['status', 'notes', 'owner', 'styleCode', 'brandId']) if (k in body) patch[k] = body[k];
    if (body.brandRefs) patch.fusion = { ...sel.fusion, brandRefs: body.brandRefs.map((r) => ({ title: String(r.title || '').slice(0, 200), url: String(r.url || '').slice(0, 1000), imageUrl: String(r.imageUrl || '').slice(0, 1000), price: r.price ?? '', similarity: r.similarity || '', same: r.same || '', borrow: r.borrow || '', brand: r.brand || '' })) };
    if (body.supply) patch.supply = body.supply;
    if (body.pricing) patch.pricing = { ...sel.pricing, ...body.pricing };
    return { selection: repo.updateSelection(sel.id, patch) };
  });
  route('DELETE', '/api/selections/:id', (ctx) => { repo.deleteSelection(ctx.params.id); return { ok: true }; });
  route('POST', '/api/selections/:id/pricing', async (ctx) => {
    const sel = need(repo.getSelection(ctx.params.id), '打样名单里没有这款');
    const body = await jsonBody(ctx.req);
    const input = { ...sel.pricing, ...body };
    const decision = pricingDecision({ price: input.price ?? input.suggestedPrice, qualityCostCny: input.qualityCostCny, weightKg: input.weightKg, heightCm: input.heightCm, formula: input.formula || 'P001', params: input.params || {} });
    if (!decision.ok) throw badRequest(decision.error);
    return { selection: repo.updateSelection(sel.id, { pricing: { ...input, decision } }) };
  });
  route('POST', '/api/selections/:id/competitors/import', async (ctx) => {
    const sel = need(repo.getSelection(ctx.params.id), '打样名单里没有这款');
    const body = await readUpload(ctx);
    if (!body.file) throw badRequest('请上传竞品 CSV / JSON / xlsx');
    const parsed = parseProductFile(body.file.buffer, body.file.filename);
    const rows = parsed.items.filter((i) => !i.enrichOnly).map(({ product: r }) => ({ id: r.id, title: r.title, shop: r.shop, price: r.price, shipping: r.shipping || 0, sales: r.sales_90d ?? r.sales_30d ?? 0, gmv: r.gmv_30d, cover: r.cover_url, url: r.url }));
    const stats = competitorStats(rows);
    return { selection: repo.updateSelection(sel.id, { competitors: { source: `import:${body.file.filename}`, rows, stats, collectedAt: new Date().toISOString() }, pricing: { ...sel.pricing, suggestedPrice: stats.suggestedPrice } }) };
  });
  route('POST', '/api/selections/:id/assets', async (ctx) => {
    const sel = need(repo.getSelection(ctx.params.id), '打样名单里没有这款');
    const body = await readUpload(ctx, { all: true });
    const kind = ['brand_image', 'tk_image', 'video', 'upload', 'screenshot'].includes(body.fields.kind) ? body.fields.kind : 'upload';
    const dir = join(paths.assets, sel.id);
    mkdirSync(dir, { recursive: true });
    const saved = [];
    for (const file of body.files) {
      const info = imageInfo(file.buffer);
      const isVideo = /\.(mp4|mov|webm)$/i.test(file.filename);
      if (!info && !isVideo) throw badRequest(`${file.filename} 不是图片或视频`);
      const n = repo.listAssets(sel.id).filter((a) => a.kind === kind).length + 1;
      const ext = info ? (info.format === 'jpeg' ? 'jpg' : info.format) : extname(file.filename).slice(1).toLowerCase();
      const name = `${sel.styleCode}_${kind}_${n}_${Date.now().toString(36)}.${ext}`;
      writeFileSync(join(dir, name), file.buffer);
      saved.push(repo.addAsset({ selectionId: sel.id, productId: sel.productId, kind, localPath: name, label: body.fields.label || file.filename, source: 'upload', meta: info ? { width: info.width, height: info.height, bytes: file.buffer.length, original: file.filename } : { bytes: file.buffer.length, original: file.filename }, createdBy: actor(ctx) }));
    }
    return { assets: saved };
  });
  route('POST', '/api/selections/:id/assets/link', async (ctx) => {
    const sel = need(repo.getSelection(ctx.params.id), '打样名单里没有这款');
    const body = await jsonBody(ctx.req);
    if (!/^https?:\/\//.test(body.url || '')) throw badRequest('链接要以 http(s):// 开头');
    return { asset: repo.addAsset({ selectionId: sel.id, productId: sel.productId, kind: ['link', 'video', 'tk_image', 'brand_image', 'brand_link'].includes(body.kind) ? body.kind : 'link', url: body.url, label: body.label || '', source: 'manual', createdBy: actor(ctx) }) };
  });
  route('DELETE', '/api/assets/:id', (ctx) => { repo.deleteAsset(ctx.params.id); return { ok: true }; });
  route('PUT', '/api/selections/:id/copy', async (ctx) => {
    const sel = need(repo.getSelection(ctx.params.id), '打样名单里没有这款');
    const body = await jsonBody(ctx.req);
    const context = selectionContext(repo, sel.id, taxonomies);
    const dossier = buildDossier({ ...context, existing: { ...(sel.copy?.dossier || {}), ...(body.dossier || {}) } });
    const warnings = complianceCheck(dossier.sellingPoints, { brandNames: repo.listBrands().map((b) => b.name) });
    return { selection: repo.updateSelection(sel.id, { copy: { ...sel.copy, dossier, warnings, editedBy: actor(ctx), editedAt: new Date().toISOString() } }), warnings };
  });
  function loadSelectionStep5Input(sel) {
    const workdir = findLatestPricingWorkdir(paths.data, sel);
    if (!workdir) throw notFound('该款尚无第 5 步定价数据，请先运行「② 366天补数 + 清洗 + 出报告」');
    const product = repo.getProduct(sel.productId);
    const prepared = join(paths.data, 'pricing-inputs', sel.id);
    const stylePath = existsSync(join(workdir, '..', 'style_tags.json')) ? join(workdir, '..', 'style_tags.json') : join(prepared, 'style_tags.json');
    const targetImage = existsSync(join(workdir, 'images', `${sel.productId}.webp`))
      ? join(workdir, 'images', `${sel.productId}.webp`)
      : (product?.cover_file ? safeJoin(paths.data, product.cover_file) : '');
    const input = loadPricingReportInput(workdir, {
      styleCode: sel.styleCode,
      productTitle: product?.cn_name || product?.title || sel.styleCode,
      targetId: String(sel.productId),
      targetImage,
      stylePath,
      product,
    });
    return { workdir, input };
  }

  route('POST', '/api/selections/:id/pricing/analyze', async (ctx) => {
    const sel = need(repo.getSelection(ctx.params.id), '打样名单里没有这款');
    const analysis = await ensureStep5Analysis(sel, { force: true });
    return { analysis };
  });

  route('GET', '/api/selections/:id/pricing/report', (ctx) => {
    const sel = need(repo.getSelection(ctx.params.id), '打样名单里没有这款');
    const type = ctx.query.get('type') || 'pricing';
    const download = ctx.query.get('download') === '1';
    const { workdir, input } = loadSelectionStep5Input(sel);
    if (type === 'funnel') {
      const target = join(workdir, 'funnel_visual.html');
      if (!existsSync(target)) throw notFound('尚未生成全漏斗可视化，请先点击「本地重算并生成报告」');
      sendFile(ctx.res, 200, readFileSync(target), {
        type: 'text/html; charset=utf-8',
        filename: download ? `${sel.styleCode}_第5步全漏斗可视化_${stampDate()}.html` : '',
        fallback: `${sel.styleCode}-step5-funnel-${stampDate()}.html`,
      });
      return null;
    }
    const aiAnalysis = readCachedStep5Analysis(workdir);
    const { html } = buildCombinedPricingReport({ ...input, aiAnalysis });
    try { writeFileSync(join(workdir, 'pricing_report.html'), html, 'utf8'); } catch {}
    sendFile(ctx.res, 200, Buffer.from(html, 'utf8'), {
      type: 'text/html; charset=utf-8',
      filename: download ? `${sel.styleCode}_第5步定价决策报告_${stampDate()}.html` : '',
      fallback: `${sel.styleCode}-step5-pricing-report-${stampDate()}.html`,
    });
    return null;
  }, { write: false });

  route('GET', '/api/selections/:id/pricing/export.xlsx', (ctx) => {
    const sel = need(repo.getSelection(ctx.params.id), '打样名单里没有这款');
    const { input } = loadSelectionStep5Input(sel);
    const xlsx = buildStep5PricingXlsx(input);
    sendFile(ctx.res, 200, xlsx, {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      filename: `${sel.styleCode}_第5步定价决策_${stampDate()}.xlsx`,
      fallback: `${sel.styleCode}-step5-pricing-${stampDate()}.xlsx`,
    });
    return null;
  }, { write: false });
  route('GET', '/api/selections/:id/dossier.xlsx', (ctx) => {
    const context = need(selectionContext(repo, ctx.params.id, taxonomies), '打样名单里没有这款');
    const dossier = buildDossier({ ...context, existing: context.selection.copy?.dossier || {} });
    const name = `${context.selection.styleCode}_产品档案_${new Date().toISOString().slice(0, 10)}.xlsx`;
    sendFile(ctx.res, 200, dossierXlsx(dossier, { title: context.product.cn_name || context.product.title || context.selection.styleCode }), { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', filename: name, fallback: 'dossier.xlsx' });
  }, { write: false });
  route('GET', '/api/selections/:id/package.zip', (ctx) => {
    const context = need(selectionContext(repo, ctx.params.id, taxonomies), '打样名单里没有这款');
    const sel = context.selection;
    const files = {};
    const assets = repo.listAssets(sel.id);
    for (const a of assets) {
      if (!a.localPath) continue;
      const file = assetFile(paths, a);
      if (existsSync(file)) files[`${a.kind === 'tk_image' ? '1_TK参考图' : a.kind === 'brand_image' ? '2_大牌参考图' : '4_其他素材'}/${basename(a.localPath)}`] = readFileSync(file);
    }
    for (const g of repo.listGenerations({ selectionId: sel.id })) {
      if (g.status !== 'done' || !g.outputPath || !existsSync(g.outputPath)) continue;
      if (g.kind === 'compare') files[`3_溶图/${basename(g.outputPath)}`] = readFileSync(g.outputPath);
      else if (g.isFinal) files[`3_溶图/${basename(g.outputPath)}`] = readFileSync(g.outputPath);
    }
    const links = assets.filter((a) => a.url).map((a) => [a.kind, a.label, a.url, a.meta?.views ?? '', a.meta?.sales ?? '']);
    for (const r of sel.fusion?.brandRefs || []) links.push(['brand_ref', r.title || r.brand || '', r.url, '', '']);
    files['链接清单.csv'] = toCsv(['类型', '说明', '链接', '播放', '销量'], links);
    files[`${sel.styleCode}_产品档案.xlsx`] = dossierXlsx(buildDossier({ ...context, existing: sel.copy?.dossier || {} }), { title: sel.styleCode });
    sendFile(ctx.res, 200, zipFiles(files), { type: 'application/zip', filename: `${sel.styleCode}_开品资料包.zip`, fallback: `${sel.styleCode}.zip` });
  }, { write: false });

  // ----- 生图（步骤 7） -----
  route('POST', '/api/seedream/size', async (ctx) => {
    const body = await jsonBody(ctx.req);
    try { return computeSize({ ...body, minPixels: config.seedream.minPixels, maxPixels: config.seedream.maxPixels }); } catch (e) { throw badRequest(e.message); }
  }, { write: false });
  route('POST', '/api/uploads', async (ctx) => {
    const body = await readUpload(ctx, { all: true });
    const out = [];
    for (const file of body.files) {
      const info = imageInfo(file.buffer);
      if (!info) throw badRequest(`${file.filename} 不是图片`);
      if (file.buffer.length > config.seedream.maxRefBytes) throw badRequest(`${file.filename} 超过 ${Math.round(config.seedream.maxRefBytes / 1024 / 1024)}MB`);
      const name = `up_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}.${info.format === 'jpeg' ? 'jpg' : info.format}`;
      writeFileSync(join(paths.uploads, name), file.buffer);
      out.push({ upload: name, filename: file.filename, ...info, url: `/files/uploads/${name}` });
    }
    return { uploads: out };
  });
  route('GET', '/api/generations', (ctx) => {
    const selectionId = ctx.query.get('selectionId');
    return { generations: repo.listGenerations({ selectionId: selectionId == null ? undefined : selectionId, projectId: ctx.query.get('projectId') || '', limit: Number(ctx.query.get('limit')) || 100 }) };
  }, { write: false });
  route('POST', '/api/generations', async (ctx) => {
    const body = await jsonBody(ctx.req);
    if (!seedream.configured) throw badRequest('还没有配置 Seedream：主机 .env 里填 ARK_API_KEYS 后重启服务');
    const sel = body.selectionId ? need(repo.getSelection(body.selectionId), '打样名单里没有这款') : null;
    const refs = (body.refs || []).slice(0, 20);
    if (refs.length > config.seedream.maxRefs) throw badRequest(`参考图最多 ${config.seedream.maxRefs} 张`);
    if (!String(body.prompt || '').trim()) throw badRequest('提示词不能为空');
    let size;
    try { size = computeSize({ quality: body.quality || config.seedream.defaultQuality, ratio: body.width ? undefined : (body.ratio || config.seedream.defaultSize), width: body.width, height: body.height, minPixels: config.seedream.minPixels, maxPixels: config.seedream.maxPixels }); } catch (e) { throw badRequest(e.message); }
    const count = Math.max(1, Math.min(4, Number(body.count) || 1));
    const created = [];
    for (let i = 0; i < count; i += 1) {
      // “每组生成 N 张”= N 个独立请求（各自计费），不是一次请求出多张
      const g = repo.createGeneration({ projectId: sel?.projectId || body.projectId || '', selectionId: sel?.id || '', kind: body.kind || 'fusion', prompt: body.prompt, model: config.seedream.model, size: size.size, quality: body.width ? '' : (body.quality || config.seedream.defaultQuality), ratio: body.width ? '' : (body.ratio || config.seedream.defaultSize), refs, status: 'queued', parentId: body.parentId || '', createdBy: actor(ctx) });
      const job = jobs.enqueue('seedream.generate', { projectId: g.projectId, params: { generationId: g.id }, createdBy: actor(ctx), title: `生图 ${sel?.styleCode || ''} ${size.size}` });
      created.push(repo.updateGeneration(g.id, { jobId: job.id }));
    }
    return { generations: created, size };
  });
  route('PUT', '/api/generations/:id', async (ctx) => {
    const g = need(repo.getGeneration(ctx.params.id), '生图记录不存在');
    const body = await jsonBody(ctx.req);
    return { generation: repo.updateGeneration(g.id, { ...('isFinal' in body ? { isFinal: Boolean(body.isFinal) } : {}) }) };
  });
  route('POST', '/api/generations/:id/resubmit', async (ctx) => {
    const g = need(repo.getGeneration(ctx.params.id), '生图记录不存在');
    const body = await jsonBody(ctx.req);
    if (g.status === 'uncertain' && !body.confirmed) throw badRequest('上次请求结果不确定（可能已经生成并计费）。先到方舟控制台核对，确认没有出图再重新提交。');
    if (!['failed', 'uncertain', 'canceled'].includes(g.status)) throw badRequest('只有失败或结果不确定的记录可以重新提交');
    const next = repo.createGeneration({ ...g, id: undefined, status: 'queued', parentId: g.id, createdBy: actor(ctx) });
    const job = jobs.enqueue('seedream.generate', { projectId: next.projectId, params: { generationId: next.id }, createdBy: actor(ctx), title: `重新生图 ${next.size}` });
    return { generation: repo.updateGeneration(next.id, { jobId: job.id }) };
  });
  // 对照图：浏览器里用 canvas 拼好（TK 参考 | 大牌参考 | 我们的溶图），传上来存档
  route('POST', '/api/generations/compare', async (ctx) => {
    const body = await readUpload(ctx);
    const sel = need(repo.getSelection(body.fields.selectionId), '打样名单里没有这款');
    const file = body.file;
    const info = file && imageInfo(file.buffer);
    if (!info) throw badRequest('对照图不是图片');
    const dir = join(paths.generations, sel.id);
    mkdirSync(dir, { recursive: true });
    let name = `${fusionFileName(sel.styleCode, 'compare')}.${info.format === 'jpeg' ? 'jpg' : info.format}`;
    if (existsSync(join(dir, name))) name = name.replace(/(\.\w+)$/, `_${Date.now().toString(36)}$1`);
    writeFileSync(join(dir, name), file.buffer);
    let sources = [];
    try { sources = JSON.parse(body.fields.sources || '[]'); } catch { sources = []; }
    const g = repo.createGeneration({ projectId: sel.projectId, selectionId: sel.id, kind: 'compare', prompt: '对照图（TK 参考 | 大牌参考 | 溶图）', refs: sources, status: 'done', createdBy: actor(ctx) });
    return { generation: repo.updateGeneration(g.id, { outputPath: join(dir, name), width: info.width, height: info.height, size: `${info.width}x${info.height}`, finishedAt: new Date().toISOString() }) };
  });
  route('POST', '/api/prompts/build', async (ctx) => {
    const body = await jsonBody(ctx.req);
    const template = PROMPT_TEMPLATES[body.template] || PROMPT_TEMPLATES.fusion;
    return { prompt: template.build(body.fields || {}) };
  }, { write: false });

  // ---------- 请求入口 ----------
  async function readUpload(ctx, { all = false } = {}) {
    const type = String(ctx.req.headers['content-type'] || '');
    if (type.startsWith('multipart/form-data')) {
      const { fields, files } = parseMultipart(await rawBody(ctx.req), type);
      return { fields, files, file: all ? files[0] : files[0] };
    }
    const body = type.includes('json') ? await jsonBody(ctx.req) : {};
    return { fields: body, files: [], file: null };
  }

  function compactProduct(p) {
    const flat = flatAxes(p.tags);
    return {
      id: p.id, title: p.title, cn_name: p.cn_name, shop: p.shop, category: p.category, price: p.price, sales_30d: p.sales_30d, sales_90d: p.sales_90d, sales_total: p.sales_total,
      gmv_30d: p.gmv_30d, gmv_total: p.gmv_total, creators: p.creators, videos: p.videos, listed_at: p.listed_at, cover_url: p.cover_url, cover_file: p.cover_file, url: p.url,
      tags: flat, tagSource: p.tagSource, review: p.tags?.review || [], grid: p.grid?.cell ? { crowd: p.grid.crowd, scene: p.grid.scene, style: p.grid.style, styleName: p.grid.styleName, timeTags: p.grid.timeTags, outOfScope: p.grid.outOfScope, manual: Boolean(p.grid.manual) } : null,
      monthly: p.monthly, reviewStats: p.reviewStats, detail: p.detail?.range ? p.detail : null,
    };
  }

  async function handle(req, res) {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const access = accounts.check({ pathname: url.pathname, headers: req.headers, remoteAddress: req.socket.remoteAddress });
    if (!access.ok) {
      if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/files/')) return json(res, 401, { error: 'LOGIN_REQUIRED' });
      res.writeHead(302, { location: `/login.html?next=${encodeURIComponent(url.pathname + url.search)}` });
      return res.end();
    }
    const user = access.user || null;
    if (url.pathname === '/api/live') {
      req.socket.setTimeout(0);
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive' });
      res.write('retry: 2000\n\n');
      liveClients.add(res);
      req.on('close', () => liveClients.delete(res));
      return undefined;
    }
    if (url.pathname.startsWith('/api/')) {
      const match = routes.find((r) => r.method === req.method && r.pattern.test(url.pathname));
      if (!match) return json(res, 404, { error: '接口不存在' });
      const m = url.pathname.match(match.pattern);
      const params = Object.fromEntries(match.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
      const ctx = { req, res, url, query: url.searchParams, params, user, loopback: Boolean(access.loopback) };
      try {
        if (match.admin && accounts.enabled && user?.role !== 'admin' && !access.loopback) throw new HttpError(403, '只有管理员可以做这个操作');
        if (match.write && accounts.enabled && !user && !access.loopback) throw new HttpError(401, 'LOGIN_REQUIRED');
        const out = await match.handler(ctx);
        if (out !== undefined && !res.headersSent) json(res, 200, out);
      } catch (error) {
        const status = error.status || 400;
        if (status >= 500 || !error.status) diag.log('api-error', { path: url.pathname, error: error.message }, 'WARN');
        if (!res.headersSent) json(res, status, { error: error.message || String(error) });
      }
      return undefined;
    }
    // 文件
    if (url.pathname.startsWith('/files/')) {
      const [, , kind, ...rest] = url.pathname.split('/').map((s) => decodeURIComponent(s));
      if (kind === 'assets') { if (serveStatic(req, res, paths.assets, rest.join('/'), { cache: 'private, max-age=3600' })) return undefined; }
      else if (kind === 'uploads') { if (serveStatic(req, res, paths.uploads, rest.join('/'), { cache: 'private, max-age=3600' })) return undefined; }
      else if (kind === 'covers') { if (serveStatic(req, res, paths.covers, rest.join('/'), { cache: 'private, max-age=86400' })) return undefined; }
      else if (kind === 'generations') {
        const g = repo.getGeneration(rest[0]);
        if (g?.outputPath && safeJoin(paths.generations, g.outputPath.slice(paths.generations.length + 1)) && existsSync(g.outputPath)) {
          const dl = url.searchParams.get('download') === '1';
          res.writeHead(200, { 'content-type': g.outputPath.endsWith('.jpg') ? 'image/jpeg' : 'image/png', 'cache-control': 'private, max-age=86400', ...(dl ? { 'content-disposition': contentDisposition(basename(g.outputPath), 'image.png') } : {}) });
          return res.end(readFileSync(g.outputPath));
        }
      }
      res.writeHead(404); return res.end('Not found');
    }
    const relative = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    // vendor/ 下的第三方库目录名带版本号，内容不会变，浏览器缓存一年
    if (serveStatic(req, res, paths.public, relative, relative.startsWith('vendor/') ? { cache: 'public, max-age=31536000, immutable' } : undefined)) return undefined;
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('Not found');
  }

  // 品牌官网监控：每天到点（主机本地时间）自动采集一次；当天跑过就不再跑
  function tickBrandMonitor(now = new Date()) {
    const cfg = monitorSettings();
    if (!cfg.enabled) return null;
    const [hh, mm] = cfg.time.split(':').map(Number);
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    if (cfg.lastDate === today || now.getHours() * 60 + now.getMinutes() < hh * 60 + mm) return null;
    store.setSetting('brands:monitor', { ...cfg, lastDate: today });
    const ids = monitorBrandIds(cfg);
    if (!ids.length) return null;
    store.event('BRAND_MONITOR', `每日品牌官网监控：${ids.length} 个品牌`, { actor: 'scheduler' });
    return jobs.enqueue('brand.collect', { params: { brandIds: ids, scheduled: true, tag: Boolean(cfg.tag) }, createdBy: 'scheduler', dedupe: true, title: `每日品牌官网监控：${ids.length} 个品牌` });
  }
  // AI 找新品牌定时巡检：按间隔天数（默认每 7 天）到点自动跑一次选中的 AI 搜索 + 官网实测落库
  function tickBrandDiscover(now = new Date()) {
    const cfg = discoverSettings();
    const sc = cfg.schedule || {};
    if (!sc.enabled) return null;
    const [hh, mm] = String(sc.time || '10:00').split(':').map(Number);
    if (now.getHours() * 60 + now.getMinutes() < hh * 60 + mm) return null;
    const intervalMs = Math.max(1, Number(sc.intervalDays) || 7) * 86_400_000;
    const lastMs = sc.lastRunAt ? Date.parse(sc.lastRunAt) : 0;
    if (lastMs && now.getTime() - lastMs < intervalMs - 3600_000) return null;
    const aiAvail = aiSearch.status();
    const defaultAi = ['tavily', 'exa', 'online_llm'].filter((k) => aiAvail[k]);
    const activeSources = (cfg.sources || []).filter((x) => x !== 'paste');
    const sources = activeSources.length ? activeSources : (defaultAi.length ? defaultAi : ['model']);
    const nextCfg = { ...cfg, schedule: { ...sc, lastRunAt: now.toISOString() } };
    store.setSetting('brands:discover', nextCfg);
    store.event('BRAND_DISCOVER_SCHEDULE', `定时 AI 找新品牌（${sources.join(' + ')}）`, { actor: 'scheduler' });
    return jobs.enqueue('brand.discover', {
      params: { ...nextCfg, sources, scheduled: true, recheck: false, threshold: threshold() },
      createdBy: 'scheduler',
      dedupe: true,
      title: `定时 AI 找新品牌（每 ${sc.intervalDays || 7} 天）`,
    });
  }
  let monitorTimer = null;

  const server = http.createServer((req, res) => { handle(req, res).catch((error) => { diag.log('server-error', { error: error.message, stack: error.stack }, 'ERROR'); if (!res.headersSent) json(res, 500, { error: '服务内部出错' }); }); });

  return {
    server, store, repo, jobs, monitor, ego, seedream, llm, aiSearch, diag, paths, helpers, tickBrandMonitor, tickBrandDiscover,
    start() {
      jobs.start(); monitor.start(); diag.prune();
      monitorTimer = setInterval(() => {
        try { tickBrandMonitor(); } catch (error) { diag.log('brand-monitor', { error: error.message }, 'WARN'); }
        try { tickBrandDiscover(); } catch (error) { diag.log('brand-discover-schedule', { error: error.message }, 'WARN'); }
      }, 60_000);
    },
    stop() {
      jobs.stop(); monitor.stop(); clearInterval(ping); clearInterval(monitorTimer);
      for (const res of liveClients) { try { res.end(); } catch { /* ignore */ } }
      liveClients.clear();
    },
  };
}
