// 把各部分组装起来：存储、任务、适配层、接口路由。server.mjs 只负责监听端口和退出。
import http from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, basename, extname } from 'node:path';
import { APP_DIR, SERVICE_NAME, publicConfig } from './config.mjs';
import { createStore } from './store.mjs';
import { createRepo } from './repo.mjs';
import { createAccounts, publicUser, sessionCookie, cookieValue, SESSION_COOKIE } from './host/accounts.mjs';
import { createMonitor, createDiagLog, createNotifier } from './host/monitor.mjs';
import { createJobRunner, JOB_STATUS } from './pipeline/jobs.mjs';
import { registerHandlers, selectionContext, assetFile } from './pipeline/handlers.mjs';
import { STEPS, CHAIN, JOB_STEP, projectSteps } from './pipeline/steps.mjs';
import { createEgoAdapter } from './providers/ego-adapter.mjs';
import { createSeedream, computeSize, RATIOS, QUALITY_SIDE, SeedreamError } from './providers/seedream.mjs';
import { createLlm } from './providers/llm.mjs';
import { json, jsonBody, rawBody, parseMultipart, sendFile, serveStatic, HttpError, notFound, badRequest, contentDisposition, safeJoin } from './lib/http.mjs';
import { imageInfo } from './lib/image-info.mjs';
import { buildXlsx, zipFiles } from './lib/xlsx.mjs';
import { toCsv } from './lib/csv.mjs';
import { csvObjects } from './lib/csv.mjs';
import { SEED_BRANDS, isTarget, DEFAULT_MEDIAN_THRESHOLD } from './domain/brands.mjs';
import { AXES, RULERS, EXTRA, flatAxes } from './domain/tagging.mjs';
import { profileFromScoredRows, describeLanguage, scoreProduct, TIER } from './domain/matching.mjs';
import { CROWDS, SCENES, STYLES, DRESS_CODES, ENVS, assignGrid } from './domain/grid.mjs';
import { ROUNDS, DEFAULT_PARAMS as FUNNEL_DEFAULTS, evaluateProduct, funnelSummary } from './domain/funnel.mjs';
import { parseProductFile, normalizeProduct } from './domain/products.mjs';
import { PRICING_DEFAULTS, TAIL_TIERS, pricingDecision, competitorStats } from './domain/pricing.mjs';
import { PROMPT_TEMPLATES, fusionDefaults, fusionReadiness, fusionFileName } from './domain/fusion.mjs';
import { buildDossier, complianceCheck, dossierXlsx, FORBIDDEN_RULES } from './domain/copywriting.mjs';

export function createApp(config, overrides = {}) {
  const paths = {
    data: config.dataDir,
    assets: join(config.dataDir, 'assets'),
    uploads: join(config.dataDir, 'uploads'),
    generations: join(config.dataDir, 'generations'),
    public: join(APP_DIR, 'public'),
  };
  for (const dir of [paths.data, paths.assets, paths.uploads, paths.generations]) mkdirSync(dir, { recursive: true });

  const store = overrides.store || createStore(config.dbFile);
  const repo = createRepo(store);
  const accounts = createAccounts({ store, inviteCode: config.accessToken, trustLoopback: config.trustLoopback });
  const diag = createDiagLog(config.logDir);
  const notify = overrides.notify || createNotifier({ webhook: config.dingtalkWebhook, store });
  const llm = overrides.llm || createLlm(config.llm);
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

  const jobs = createJobRunner({
    store,
    lanes: { llm: 2, seedream: config.seedream.concurrency, browser: 1, python: 1, local: 2 },
    onFinished(job) {
      if (!job) return;
      diag.log('job', { id: job.id, type: job.type, status: job.status, message: job.message, error: job.error }, job.status === 'failed' ? 'WARN' : 'INFO');
      if (job.status === 'blocked') notify(`任务停下等人处理：${job.title} —— ${job.message}`);
      if (job.status === 'done' && job.params?.chain && CHAIN[job.type] && job.projectId) {
        const next = CHAIN[job.type];
        jobs.enqueue(next, { projectId: job.projectId, params: { chain: true, ...(job.params.selectionIds ? { selectionIds: job.params.selectionIds } : {}) }, createdBy: job.createdBy, title: undefined });
      }
    },
  });
  monitor = createMonitor({ ego, store, config, llm, seedream, jobs });
  const helpers = registerHandlers(jobs, { store, repo, config, ego, llm, seedream, paths, notify });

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
    grid: { crowds: CROWDS.map((c) => ({ key: c.key, en: c.en })), dressCodes: DRESS_CODES, envs: ENVS, scenes: SCENES, styles: STYLES },
    funnel: { rounds: ROUNDS, defaults: FUNNEL_DEFAULTS },
    pricing: { defaults: PRICING_DEFAULTS, tailTiers: TAIL_TIERS },
    seedreamOptions: { ratios: Object.keys(RATIOS), qualities: Object.keys(QUALITY_SIDE) },
    promptTemplates: Object.fromEntries(Object.entries(PROMPT_TEMPLATES).map(([k, v]) => [k, v.label])),
    forbiddenRules: FORBIDDEN_RULES, jobStatus: JOB_STATUS, medianThreshold: store.getSetting('brands:medianThreshold', DEFAULT_MEDIAN_THRESHOLD),
  }), { write: false });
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
    const brandIds = body.brandIds?.length ? body.brandIds : repo.listBrands().filter((b) => isTarget(b, threshold())).map((b) => b.id);
    const project = repo.createProject({ ...body, brandIds, createdBy: actor(ctx) });
    store.event('PROJECT_CREATED', project.name, { projectId: project.id, actor: actor(ctx) });
    return { project };
  });
  route('GET', '/api/projects/:id', (ctx) => {
    const project = need(repo.getProject(ctx.params.id), '项目不存在');
    return { project, steps: projectSteps({ store, repo, project, threshold: threshold() }), brands: repo.listBrands().filter((b) => project.brandIds.includes(b.id)).map(brandSummary) };
  }, { write: false });
  route('PUT', '/api/projects/:id', async (ctx) => {
    need(repo.getProject(ctx.params.id), '项目不存在');
    const body = await jsonBody(ctx.req);
    const allowed = Object.fromEntries(Object.entries(body).filter(([k]) => ['name', 'category', 'notes', 'brandIds', 'params', 'status', 'stepState'].includes(k)));
    return { project: repo.updateProject(ctx.params.id, allowed) };
  });

  // ----- 品牌（步骤 1） -----
  const brandStats = () => repo.brandStats();
  function brandSummary(b, stats = brandStats()) {
    return { ...b, language: undefined, languageSummary: b.language?.affinity ? { source: b.language.source, sampleCount: b.language.sampleCount, text: describeLanguage(b.language), signatureValues: b.language.signatureValues, signatureWords: (b.language.signatureWords || []).slice(0, 10), dna: (b.language.classes?.dna || []).slice(0, 8) } : null, stats: stats[b.id] || { products: 0, tagged: 0, withImage: 0 }, target: isTarget(b, threshold()) };
  }
  route('GET', '/api/brands', () => { const stats = brandStats(); return { brands: repo.listBrands().map((b) => brandSummary(b, stats)), threshold: threshold() }; }, { write: false });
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
    let text = body.file?.buffer.toString('utf8');
    let label = body.file?.filename;
    if (!text && body.fields.repoFile === 'p5') {
      const file = join(config.repoDataDir, '1品牌设计语言', 'claude脚本', 'out', 'p5_brand_products.csv');
      if (!existsSync(file)) throw badRequest(`仓库里没有 ${file}（先 git lfs pull）`);
      text = readFileSync(file, 'utf8');
      label = 'p5_brand_products.csv';
    }
    if (!text) throw badRequest('请上传 CSV');
    const job = jobs.enqueue('brand.import', { params: { text, label }, createdBy: actor(ctx), title: `导入品牌商品：${label}` });
    return { job: { ...job, params: { label } } };
  });
  route('POST', '/api/brands/:id/language/import', async (ctx) => {
    const brand = need(repo.getBrand(ctx.params.id), '品牌不存在');
    const body = await readUpload(ctx);
    let text = body.file?.buffer.toString('utf8');
    if (!text && body.fields.repoFile === 'buddylove') {
      const file = join(config.repoDataDir, '4把top1000的通过8轮漏斗完成产品筛选', 'BuddyLove匹配_1197款（按照2层筛选的结果）', 'BuddyLove匹配结果.csv');
      text = readFileSync(file, 'utf8');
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
      if (!path || !existsSync(path)) throw badRequest('仓库里没有这个文件（先 git lfs pull）');
      file = { buffer: readFileSync(path), filename: basename(path) };
    }
    if (!file) throw badRequest('请上传 xlsx / csv / json');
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
    store.event('PRODUCTS_IMPORTED', `${file.filename}：${ids.length} 款${tagged ? `（带标签 ${tagged}）` : ''}${enriched ? `，补月销/差评 ${enriched}` : ''}`, { projectId: project.id, actor: actor(ctx) });
    let job = null;
    if (ids.length && body.fields.autoFilter !== '0') job = jobs.enqueue('products.filter', { projectId: project.id, params: { chain: body.fields.chain === '1' }, createdBy: actor(ctx) });
    return { kind: parsed.kind, imported: ids.length, tagged, enriched, job };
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
      products: list.slice(offset, offset + limit).map((p) => ({ ...compactProduct(p), rank: p.rank, included: p.included, filterReason: p.filterReason, match: matches?.get(p.id) ? { score: matches.get(p.id).score, tier: matches.get(p.id).tier } : null })),
    };
  }, { write: false });
  route('GET', '/api/products/:id', (ctx) => ({ product: need(repo.getProduct(ctx.params.id), '商品不存在') }), { write: false });
  route('PUT', '/api/products/:id/tags', async (ctx) => {
    const product = need(repo.getProduct(ctx.params.id), '商品不存在');
    const body = await jsonBody(ctx.req);
    const tags = { ...product.tags, axes: { ...(product.tags.axes || {}) }, rulers: { ...(product.tags.rulers || {}), ...(body.rulers || {}) } };
    for (const [axis, value] of Object.entries(body.axes || {})) {
      if (!AXES[axis]) continue;
      if (!value) delete tags.axes[axis];
      else if (AXES[axis].values.includes(value)) tags.axes[axis] = { value, conf: 1, source: 'manual' };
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
    return { cells, styleCells, opportunities: project.stepState?.grid?.opportunities || [], styleOpportunities: project.stepState?.grid?.styleCells || [], gridded: items.filter((p) => p.grid?.cell).length, total: items.length };
  }, { write: false });

  // ----- 漏斗（步骤 4） -----
  route('GET', '/api/projects/:id/funnel', (ctx) => {
    const project = need(repo.getProject(ctx.params.id), '项目不存在');
    const brandId = ctx.query.get('brandId') || project.brandIds[0] || '';
    const rows = repo.listFunnel(project.id, { brandId, destination: ctx.query.get('destination') || '' });
    const all = ctx.query.get('destination') ? repo.listFunnel(project.id, { brandId }) : rows;
    const matches = new Map(repo.listMatches(project.id, { brandId }).map((m) => [m.productId, m]));
    const selections = new Map(repo.listSelections(project.id).map((s) => [s.productId, s]));
    const order = { 稳妥款: 0, 可做款: 1, 待供应链审查: 2, 保留: 3, 观察池: 4, 淘汰: 5, 出局: 6 };
    const list = rows.map((r) => {
      const p = repo.getProduct(r.productId);
      return { ...r, product: p && compactProduct(p), match: matches.get(r.productId) || null, selectionId: selections.get(r.productId)?.id || '' };
    }).sort((a, b) => (order[a.destination] ?? 9) - (order[b.destination] ?? 9) || (b.match?.score || 0) - (a.match?.score || 0));
    const limit = Math.min(1000, Number(ctx.query.get('limit')) || 300);
    return { brandId, summary: funnelSummary(all), total: list.length, rows: list.slice(0, limit), byBrand: project.stepState?.funnel?.summaries || {} };
  }, { write: false });
  route('PUT', '/api/projects/:id/funnel/:brandId/:productId', async (ctx) => {
    const project = need(repo.getProject(ctx.params.id), '项目不存在');
    const brand = need(repo.getBrand(ctx.params.brandId), '品牌不存在');
    const product = need(repo.getProduct(ctx.params.productId), '商品不存在');
    const body = await jsonBody(ctx.req);
    const current = repo.getFunnel(project.id, brand.id, product.id);
    const manual = { ...(current?.manual || {}) };
    if (body.round) {
      if (body.clear) delete manual[body.round];
      else manual[body.round] = { ...(manual[body.round] || {}), ...(body.result ? { result: body.result } : {}), ...(body.checks ? { checks: { ...(manual[body.round]?.checks || {}), ...body.checks } } : {}), note: body.note ?? manual[body.round]?.note ?? '', by: actor(ctx), at: new Date().toISOString() };
    }
    const match = scoreProduct(product.tags, brand.language || {});
    const res = evaluateProduct({ product, tags: product.tags, grid: product.grid, match, brand: { name: brand.name, medianPrice: brand.medianPrice }, manual, monthly: product.monthly, reviews: product.reviewStats }, project.params.funnel || {});
    repo.saveFunnel(project.id, brand.id, product.id, res, manual);
    store.event('FUNNEL_MANUAL', `${product.id} ${body.round || ''} → ${res.destination}`, { projectId: project.id, actor: actor(ctx) });
    return { funnel: repo.getFunnel(project.id, brand.id, product.id), match };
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
      created.push(repo.createSelection({ projectId: project.id, productId, brandId: body.brandId || '', createdBy: actor(ctx), styleCodePrefix: project.params.styleCodePrefix || 'QYFTK', notes: body.notes || '' }));
    }
    store.event('SELECTION_ADDED', `加入打样名单 ${created.map((s) => s.styleCode).join('、')}`, { projectId: project.id, actor: actor(ctx) });
    return { selections: created };
  });
  route('GET', '/api/selections/:id', (ctx) => {
    const context = need(selectionContext(repo, ctx.params.id), '打样名单里没有这款');
    const generations = repo.listGenerations({ selectionId: ctx.params.id });
    const assets = repo.listAssets(ctx.params.id);
    const dossier = context.selection.copy?.dossier ? { ...context.selection.copy.dossier, auto: buildDossier({ ...context, existing: context.selection.copy.dossier }).auto } : buildDossier(context);
    return {
      ...context, brand: { ...context.brand, language: undefined, languageText: describeLanguage(context.brand.language || {}) },
      assets, generations, dossier, copyMeta: { source: context.selection.copy?.source || '', warnings: context.selection.copy?.warnings || [], generatedAt: context.selection.copy?.generatedAt || '' },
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
    const context = selectionContext(repo, sel.id);
    const dossier = buildDossier({ ...context, existing: { ...(sel.copy?.dossier || {}), ...(body.dossier || {}) } });
    const warnings = complianceCheck(dossier.sellingPoints, { brandNames: repo.listBrands().map((b) => b.name) });
    return { selection: repo.updateSelection(sel.id, { copy: { ...sel.copy, dossier, warnings, editedBy: actor(ctx), editedAt: new Date().toISOString() } }), warnings };
  });
  route('GET', '/api/selections/:id/dossier.xlsx', (ctx) => {
    const context = need(selectionContext(repo, ctx.params.id), '打样名单里没有这款');
    const dossier = buildDossier({ ...context, existing: context.selection.copy?.dossier || {} });
    const name = `${context.selection.styleCode}_产品档案_${new Date().toISOString().slice(0, 10)}.xlsx`;
    sendFile(ctx.res, 200, dossierXlsx(dossier, { title: context.product.cn_name || context.product.title || context.selection.styleCode }), { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', filename: name, fallback: 'dossier.xlsx' });
  }, { write: false });
  route('GET', '/api/selections/:id/package.zip', (ctx) => {
    const context = need(selectionContext(repo, ctx.params.id), '打样名单里没有这款');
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
      gmv_30d: p.gmv_30d, gmv_total: p.gmv_total, creators: p.creators, videos: p.videos, listed_at: p.listed_at, cover_url: p.cover_url, url: p.url,
      tags: flat, tagSource: p.tagSource, review: p.tags?.review || [], grid: p.grid?.cell ? { crowd: p.grid.crowd, scene: p.grid.scene, style: p.grid.style, styleName: p.grid.styleName, timeTags: p.grid.timeTags, outOfScope: p.grid.outOfScope, manual: Boolean(p.grid.manual) } : null,
      monthly: p.monthly, reviewStats: p.reviewStats,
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
    if (serveStatic(req, res, paths.public, relative)) return undefined;
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('Not found');
  }

  const server = http.createServer((req, res) => { handle(req, res).catch((error) => { diag.log('server-error', { error: error.message, stack: error.stack }, 'ERROR'); if (!res.headersSent) json(res, 500, { error: '服务内部出错' }); }); });

  return {
    server, store, repo, jobs, monitor, ego, seedream, llm, diag, paths, helpers,
    start() { jobs.start(); monitor.start(); diag.prune(); },
    stop() {
      jobs.stop(); monitor.stop(); clearInterval(ping);
      for (const res of liveClients) { try { res.end(); } catch { /* ignore */ } }
      liveClients.clear();
    },
  };
}
