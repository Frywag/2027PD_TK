// 每种后台任务具体做什么。依赖都从 deps 传进来，测试时可以换成假的。
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, copyFileSync } from 'node:fs';
import { legacyParse } from '../../scripts/collect-longwindow-ego.mjs';
import { csvObjects } from '../lib/csv.mjs';
import { join, basename, dirname, resolve, sep } from 'node:path';
import { mapPool, JobBlocked } from './jobs.mjs';
import { egoErrorCode } from '../providers/ego-adapter.mjs';
import { validateRange, rangeDays, DETAIL_DATASETS } from '../providers/echotik-detail.mjs';
import { runPython, pricingPythonPreflight } from '../providers/python-runner.mjs';
import { runCompetitorPricing, runPricingCleanAndReport, latestCompleteBaseDate, findLatestPricingWorkdir, resolveYearQuantity, generatePricingReports, runTkPdpVerification } from './competitor-pricing.mjs';
import { downloadImage, shrinkForReference, toJpeg } from '../providers/fetch-image.mjs';
import { SeedreamError } from '../providers/seedream.mjs';
import { isLanUrl } from '../providers/llm.mjs';
import { tagFromText, planFields, visionSystemPrompt, visionUserText, visionSchema, parseVisionTags, mergeTags, recheckPlan, needsVision, createConvergence, interleave, estimateVisionCost, estimateVisionMinutes, textSettled, TAG_PROMPT_VERSION } from '../domain/tagging.mjs';
import { computeLanguage, scoreProduct, TIER } from '../domain/matching.mjs';
import { assignGrid, opportunityCells, styleFor, seenImage } from '../domain/grid.mjs';
import { evaluateProduct, funnelSummary, funnelCoreOf, MATRIX_BRAND, MATRIX_ROUNDS } from '../domain/funnel.mjs';
import { buildMatrix, matrixParams } from '../domain/matrix.mjs';
import { normalizeProduct, rankAndFilter, parseNumber } from '../domain/products.mjs';
import { parseBrandProducts, median } from '../domain/brands.mjs';
import { snapshotOf, diffSnapshots, medianOf, EVENT_KINDS, isDress, looksLikeDress, isRealProduct, isProductForCategory, normalizeShopify, inLanguageWindow, catalogOrder, LANGUAGE_WINDOW_DAYS, inferBrandCategory } from '../domain/brand-catalog.mjs';
import { KNOWN_LISTINGS, normalizeBrowserItem } from '../providers/brand-browser.mjs';
import { createBrandSites, SiteBlocked } from '../providers/brand-sites.mjs';
import { createSiteRank } from '../providers/site-rank.mjs';
import { LEAD_POOL, DEFAULT_DISCOVER, CATEGORIES, categoryOf, categoryItems, thresholdFor, parseLeadText, parseModelLeads, leadPrompt, libraryIndex, judgeLead, domainOf, VERDICTS } from '../domain/brand-discovery.mjs';
import { classifyBrandFromProducts } from '../domain/brand-echotik-classify.mjs';
import { resolveTaxonomyForProject } from '../domain/echotik-taxonomy-map.mjs';
import { competitorStats, pricingDecision } from '../domain/pricing.mjs';
import { buildDossier, copyPrompt, templateCopy, complianceCheck } from '../domain/copywriting.mjs';
import { unzip } from '../lib/xlsx.mjs';
import { isLfsPointer, lfsHint, LFS_PULL } from '../lib/lfs.mjs';
import { imageInfo } from '../lib/image-info.mjs';
import { safeJoin } from '../lib/http.mjs';

const BLOCKING = new Set(['ECHOTIK_LOGIN_REQUIRED', 'ECHOTIK_CAPTCHA', 'ECHOTIK_QUOTA', 'ECHOTIK_RATE_LIMITED', 'TK_CAPTCHA', 'TK_REGION_MISMATCH', 'TK_RATE_LIMITED', 'EGO_PROFILE_MISMATCH', 'EGO_PROFILE_UNSUPPORTED', 'USER_CONTROL', 'EGO_MISSING', 'EGO_TIMEOUT', 'ECHOTIK_HEADERS_NOT_CAPTURED', 'ECHOTIK_PAGE_CHANGED', 'EGO_API_UNSUPPORTED', 'EGO_SPACE_NOT_FOUND']);

/** 浏览器动作出错：滑块/登录/配额/过频等 → 任务停下等人处理（不算失败，可以“继续”）。 */
function rethrowBrowser(error) {
  const code = egoErrorCode(error.message);
  if (BLOCKING.has(code) || /EGO_DISABLED/.test(error.message)) throw new JobBlocked(error.message, code);
  throw error;
}

export function registerHandlers(runner, deps) {
  const { store, repo, config, ego, llm, seedream, imageHost = null, aiSearch = null, paths, notify = () => {}, taxonomies } = deps;
  const fetchRemote = deps.downloadImage || downloadImage;
  const projectTaxonomy = (project) => resolveTaxonomyForProject(project, taxonomies);
  const spaceFor = (job) => {
    const user = job.createdBy ? store.getUserByUsername(job.createdBy) : null;
    return user ? `${config.ego.spacePrefix}u-${user.slug}-echotik` : `${config.ego.spacePrefix}-echotik`;
  };

  // ---------- 封面图存在主机上 ----------
  // Echotik 导出表里的封面链接带签名和到期时间（导出后约 24 小时），过期返回 403。导入时把封面存进 data/covers/，
  // 之后看图打标、以图搜款、素材整理、页面显示都先用存下来的图，没存的才用原链接。
  const coversDir = join(paths.data, 'covers');
  const isRemote = (u) => /^https?:\/\//i.test(String(u || ''));
  const hasCover = (p) => { const f = p?.cover_file ? safeJoin(paths.data, p.cover_file) : null; return Boolean(f && existsSync(f)); };
  /** 这款封面图从哪读：存在主机上的写成 local:covers/<文件名>，没存的用原链接。 */
  const coverRef = (p) => (hasCover(p) ? `local:${p.cover_file}` : p?.cover_url || '');
  /** 服务端下载图片；遇到 HTTP 403（防盗链 / 风控站点，如 Madewell）且 Ego 可用时，改由 Ego 浏览器同源取图兜底。 */
  async function fetchImageWithFallback(url, { space = '', side = 0 } = {}) {
    try {
      return await fetchRemote(url);
    } catch (error) {
      if (!/HTTP 403/.test(error.message) || !/^https?:\/\//i.test(url) || !ego || config.ego.disabled) throw error;
      try {
        const out = await ego.brandImage({ taskSpace: space || brandSpaceFor({}), background: true, urls: [url], side: Number(side) || 640 });
        const im = (out.images || [])[0];
        if (!im || !im.ok || !im.base64) throw new Error((im && im.error) || '没有返回图片');
        const buffer = Buffer.from(im.base64, 'base64');
        const info = imageInfo(buffer);
        if (!info) throw new Error('返回内容不是图片');
        return { buffer, info };
      } catch (egoError) {
        throw new Error(`${error.message}；Ego 浏览器兜底失败：${egoError.message}`);
      }
    }
  }
  /** 读图：local:covers/… 只从 data/covers/ 读，其余按链接下载。返回 { buffer, info }。 */
  async function loadImage(ref, space = '', side = 0) {
    const s = String(ref || '');
    if (!s.startsWith('local:')) return fetchImageWithFallback(s, { space, side });
    const name = s.match(/^local:covers\/(\w[\w.-]*)$/)?.[1];
    if (!name) throw new Error(`不认识的本地图片：${s.slice(0, 80)}`);
    const buffer = readFileSync(join(coversDir, name));
    const info = imageInfo(buffer);
    if (!info) throw new Error(`主机上存的封面图读不出来：${name}`);
    return { buffer, info };
  }
  async function saveCover(p) {
    const { buffer, info } = await fetchRemote(p.cover_url);
    const name = `${String(p.id).replace(/[^\w-]/g, '_')}.${info.format === 'jpeg' ? 'jpg' : info.format}`;
    mkdirSync(coversDir, { recursive: true });
    writeFileSync(join(coversDir, name), buffer);
    repo.setProductCover(p.id, `covers/${name}`);
    return buffer.length;
  }

  /** 只补入选名单的主图；不触碰商品标签/销量。完成一款立即缓存，续跑自动复用。 */
  async function prepareSelectionCovers(ctx) {
    const requested = ctx.params.selectionIds || repo.listSelections(ctx.job.projectId).map((s) => s.id);
    const selected = [...new Set(requested)].map((id) => {
      const sel = repo.getSelection(id);
      if (!sel || sel.projectId !== ctx.job.projectId) throw new Error(`入选款不属于当前项目：${id}`);
      const product = repo.getProduct(sel.productId);
      if (!product) throw new Error(`入选商品不存在：${id}`);
      return { sel, product };
    });
    const missing = selected.filter(({ product }) => {
      if (!hasCover(product)) return true;
      try { return !imageInfo(readFileSync(safeJoin(paths.data, product.cover_file))); } catch { return true; }
    });
    if (missing.length > 20) throw new JobBlocked(`本次有 ${missing.length} 款缺主图，请分批处理（每批最多 20 款）`, 'COVER_BATCH_LIMIT');
    let completed = 0;
    for (const { sel, product } of missing) {
      ctx.checkCancel();
      ctx.progress(completed, missing.length, `${sel.styleCode} 补齐主图`);
      try {
        // 有地址先尝试直下，过期或缺失再从真实详情页更新；不调用榜单接口。
        if (isRemote(product.cover_url)) {
          try { await saveCover(product); completed += 1; continue; }
          catch (error) { ctx.log(`${sel.styleCode} 原主图不可用，读取详情页：${error.message}`, 'WARN'); }
        }
        if (config.ego.disabled || !ego?.echotikCover) throw new Error('没有启用详情页补图浏览器');
        const out = await ego.echotikCover({ taskSpace: spaceFor(ctx.job), background: true, productId: product.id });
        const url = new URL(out.coverUrl || '');
        if (out.productId !== product.id || url.protocol !== 'https:' || url.hostname !== 'cdn.echotik.live' || !url.pathname.includes('/product-cover/') || !url.pathname.endsWith(`/${product.id}_0.${url.pathname.split('.').at(-1)}`)) throw new Error('详情主图与商品 ID 不匹配');
        if (!out.base64 || out.base64.length > 17 * 1024 * 1024) throw new Error('详情页没有返回有效主图');
        const buffer = Buffer.from(out.base64, 'base64');
        const info = imageInfo(buffer);
        if (!info || info.width < 200 || info.height < 200) throw new Error('详情页返回的主图格式或尺寸无效');
        const name = `${String(product.id).replace(/[^\w-]/g, '_')}-detail.${info.format === 'jpeg' ? 'jpg' : info.format}`;
        mkdirSync(coversDir, { recursive: true });
        writeFileSync(join(coversDir, name), buffer);
        repo.setProductCoverSource(product.id, { file: `covers/${name}`, url: out.coverUrl });
        completed += 1;
        ctx.log(`${sel.styleCode} 主图已缓存：${info.width}×${info.height}`);
      } catch (error) {
        ctx.setResult({ coversSaved: completed, coversRemaining: missing.length - completed, coverFailedProductId: product.id });
        if (BLOCKING.has(egoErrorCode(error.message))) rethrowBrowser(error);
        throw new JobBlocked(`${sel.styleCode} 主图未补齐，已暂停：${error.message}`, 'PRODUCT_COVER_REQUIRED');
      }
    }
    return { saved: completed, reused: selected.length - missing.length, total: selected.length };
  }

  runner.register('selections.covers', {
    title: '补齐入选款主图（最多20款）', lane: 'browser',
    async run(ctx) {
      const result = await prepareSelectionCovers(ctx);
      return { ...result, summary: `主图准备完成：新增 ${result.saved} 款，复用 ${result.reused} 款` };
    },
  });

  // ---------- 视觉打标（品牌商品和 TK 商品共用），方案见 domain/tagging.mjs 开头 ----------
  const sha1 = (v) => createHash('sha1').update(v).digest('hex');
  // 缓存按“标签库 + 库里看图那部分的指纹”分开：词表或看图要点改了就重看，只改关键词不用重看
  const urlKey = (tx, url) => `vtag3:${tx.id}:${tx.visionHash}:u:${sha1(String(url))}`;
  const contentKey = (tx, hash) => `vtag3:${tx.id}:${tx.visionHash}:c:${hash}`;
  const transport = () => {
    const t = config.vlm.imageTransport;
    // 本地模型只收 base64 图片（LM Studio 实测 /v1 也回 "'url' field must be a base64 encoded image"；局域网的 Strata 也按 base64 传）
    if (t === 'host' && (!imageHost?.configured || llm.visionApi?.() === 'lmstudio' || /^http:\/\//.test(llm.visionBaseUrl?.() || ''))) return 'inline';
    if (t !== 'auto') return t;
    return llm.visionApi?.() === 'lmstudio' || isLanUrl(llm.visionBaseUrl?.() || '') ? 'inline' : 'url';
  };
  /** 缓存命中：缓存里问过的键覆盖这次要问的键才算。旧版缓存（vtag:）是全量输出，算全覆盖。 */
  const inflight = new Map();
  const fromCache = (entry, fields) => (entry?.tags && Array.isArray(entry.fields) && fields.every((k) => ['d', 'sp', 'u'].includes(k) || entry.fields.includes(k)) ? entry.tags : null);

  /** 下载图片，转 JPEG 缩到 side，返回给模型的图片地址（Data URL 或图床链接）和原图内容 hash。 */
  async function imageForModel(url, side, mode, signal, space = '') {
    const { buffer } = await loadImage(url, space, side);
    const hash = sha1(buffer);
    const jpg = await toJpeg(buffer, { maxSide: side });
    if (mode === 'host') {
      const up = await imageHost.upload(jpg.buffer, { filename: `${hash.slice(0, 12)}.jpg`, mime: jpg.mime, signal });
      return { url: up.url, hash, bytes: jpg.buffer.length };
    }
    return { url: `data:${jpg.mime};base64,${jpg.buffer.toString('base64')}`, hash, bytes: jpg.buffer.length };
  }

  async function askVision({ imageUrls, userText, fields, maxTokens, signal, tx, text = null }) {
    const content = [...imageUrls.map((url) => ({ type: 'image_url', image_url: { url, detail: 'low' } })), { type: 'text', text: userText }];
    const reply = await llm.chat([{ role: 'system', content: visionSystemPrompt(tx) }, { role: 'user', content }], { vision: true, json: true, schema: visionSchema(fields, { tx, text }), maxTokens, temperature: 0.1, signal });
    const parsed = parseVisionTags(reply.json, tx, fields);
    if (!parsed.keys.length) throw new Error(`VLM_BAD_OUTPUT：模型没按格式返回（${String(reply.text).replace(/\s+/g, ' ').slice(0, 120)}）`);
    return { parsed, reply };
  }

  /** 第一轮看图：只问 fields 里的键。返回 { tags, cached, seconds, outputTokens }。 */
  async function visionTag({ imageUrl, title, description, text, fields, signal, tx, space = '' }) {
    // 有候选限制（标题只说到大类）的款不走缓存：同一张图在别的标题下问出来的答案可能不在这次的候选里
    const constrained = fields.some((k) => tx.keys[k] && text?.all?.[tx.keys[k][1]]?.candidates);
    const byUrl = constrained ? null : fromCache(store.getSetting(urlKey(tx, imageUrl), null), fields);
    if (byUrl) return { tags: byUrl, cached: true };
    // 存在主机上的图（local:）没有外链可给，改成放进请求
    const mode = transport() === 'url' && !isRemote(imageUrl) ? 'inline' : transport();
    const userText = visionUserText({ title, description, text, fields, tx });
    const ask = (urls) => askVision({ imageUrls: urls, userText, fields, maxTokens: config.vlm.maxTokens, signal, tx, text });
    const started = Date.now();
    let image = null;
    let result;
    if (mode === 'url') {
      try { result = await ask([imageUrl]); } catch (error) {
        // 云端模型取不到外链图（防盗链）：服务端下载后用 Data URL 再问一次
        if (!/HTTP 4\d\d/.test(error.message) || !/^https?:/.test(imageUrl)) throw error;
        image = await imageForModel(imageUrl, config.vlm.imageSide, 'inline', signal, space);
        result = await ask([image.url]);
      }
    } else {
      image = await imageForModel(imageUrl, config.vlm.imageSide, mode, signal, space);
      const byContent = constrained ? null : fromCache(store.getSetting(contentKey(tx, image.hash), null), fields);
      if (byContent) { store.setSetting(urlKey(tx, imageUrl), { tags: byContent, fields, at: new Date().toISOString() }); return { tags: byContent, cached: true }; }
      // 同一张图正在被另一路看：等它的结果，不重复问
      const flightKey = `${tx.id}:${image.hash}`;
      const pending = constrained ? null : inflight.get(flightKey);
      if (pending) { const tags = fromCache({ tags: await pending.tags, fields: pending.fields }, fields); if (tags) return { tags, cached: true }; }
      const promise = ask([image.url]);
      if (!constrained) inflight.set(flightKey, { tags: promise.then((x) => x.parsed, () => null), fields });
      try { result = await promise; } finally { if (!constrained) inflight.delete(flightKey); }
    }
    if (!constrained) {
      const entry = { tags: result.parsed, fields, model: result.reply.model, v: TAG_PROMPT_VERSION, at: new Date().toISOString() };
      store.setSetting(urlKey(tx, imageUrl), entry);
      if (image?.hash) store.setSetting(contentKey(tx, image.hash), entry);
    }
    return { tags: result.parsed, cached: false, seconds: (Date.now() - started) / 1000, outputTokens: result.reply.outputTokens };
  }

  /** 复核轮：争议的轴用大图（最多 2 张）再问一次，只输出这几个键。 */
  async function recheckTag({ imageUrls, title, description, plan, signal, tx, text, space = '' }) {
    const mode = transport() === 'url' ? 'url' : transport();
    const urls = [];
    for (const u of imageUrls.slice(0, 2)) urls.push(mode === 'url' && isRemote(u) ? u : (await imageForModel(u, config.vlm.recheckSide, mode === 'url' ? 'inline' : mode, signal, space)).url);
    const fields = [...plan.map((p) => p.key), 'u'];
    const { parsed, reply } = await askVision({ imageUrls: urls, userText: visionUserText({ title, description, recheck: plan, tx }), fields, maxTokens: 80, signal, tx, text });
    return { tags: parsed, outputTokens: reply.outputTokens };
  }

  /**
   * 给一批商品打标。
   * opts：getImage / getImages / getTitle / getDescription / getTags / saveTags / label
   *   limitVision：最多看图多少款（有 groupOf 时是每组上限；0 = 不看图）；minutes：本次最多跑几分钟（0 = 不限，到点停，下次接着跑）
   *   groupOf + adaptive：按组轮流看图，组内分布稳定就停（品牌商品用）；recheck：有争议的款复核一轮
   *   getTaxonomy(item)：这一款用哪个品类标签库（项目选的库，或按标题认品类）
   */
  async function tagItems(ctx, items, { getImage, getImages = (it) => [getImage(it)], getTitle, getDescription = () => '', getTags, saveTags, limitVision = 200, minutes = 0, force = false, label, groupOf = null, adaptive = false, recheck = config.vlm.recheck, getTaxonomy = () => taxonomies.getDefault() }) {
    const textOnly = [];
    let toVision = [];
    const libs = new Map();
    let settledAxes = 0;
    for (const item of items) {
      const prev = getTags(item) || {};
      if (prev.axes && Object.values(prev.axes).some((a) => a.source === 'imported') && !force) continue;
      const tx = getTaxonomy(item);
      libs.set(tx.id, { name: tx.name, n: (libs.get(tx.id)?.n || 0) + 1 });
      const text = tagFromText(getTitle(item), getDescription(item), tx);
      settledAxes += tx.axisList.filter((id) => tx.axes[id].ask !== 'text' && textSettled(text.all[id])).length;
      const merged = mergeTags(text, null, prev, null, tx);
      if (needsVision(merged, { force }) && getImage(item) && llm.visionConfigured) toVision.push({ item, text, prev: merged, tx });
      else textOnly.push({ item, merged });
    }
    for (const { item, merged } of textOnly) saveTags(item, merged, merged.vision ? 'vision' : 'text');

    // 排队：按组轮流；每组 / 全部最多 limitVision 款
    let deferred = [];
    if (groupOf) {
      const per = new Map();
      const kept = [];
      for (const entry of toVision) { const g = groupOf(entry.item); const n = per.get(g) || 0; if (n < limitVision) { kept.push(entry); per.set(g, n + 1); } else deferred.push(entry); }
      toVision = interleave(kept, (e) => groupOf(e.item));
    } else {
      deferred = toVision.slice(Math.max(0, limitVision));
      toVision = toVision.slice(0, Math.max(0, limitVision));
    }
    for (const { item, prev } of deferred) saveTags(item, prev, 'text');

    const local = config.llm.priceIn === 0 && config.llm.priceOut === 0;
    // 实测速度：上次跑的“墙钟时间 / 实际调模型的款数”（已经含并发的效果）；没测过按单款 6 秒、并发折算估
    const speed = store.getSetting('vtag2:speed', null);
    const etaMin = speed?.effSeconds ? Math.round(((toVision.length * speed.effSeconds) / 60) * 10) / 10 : estimateVisionMinutes(toVision.length, { secondsPerItem: 6, concurrency: config.llm.concurrency });
    const secPer = speed?.effSeconds || 6;
    const est = estimateVisionCost(toVision.length, { priceIn: config.llm.priceIn, priceOut: config.llm.priceOut });
    const deadline = minutes > 0 ? Date.now() + minutes * 60_000 : Infinity;
    const libText = [...libs.values()].map((l) => `「${l.name}」${libs.size > 1 ? ` ${l.n} 款` : ''}`).join('、');
    const askedAvg = toVision.length ? toVision.reduce((n, e) => n + planFields(e.text, { tx: e.tx }).filter((k) => e.tx.keys[k]).length, 0) / toVision.length : 0;
    if (libs.size) ctx.log(`${label}：按${libText}标签库打标；标题平均直接定下 ${(settledAxes / Math.max(1, [...libs.values()].reduce((n, l) => n + l.n, 0))).toFixed(1)} 个轴${toVision.length ? `，要看图的款平均还剩 ${askedAvg.toFixed(1)} 个轴让模型看` : ''}`);
    ctx.log(`${label}：关键词打标 ${textOnly.length} 款；要看图 ${toVision.length} 款${deferred.length ? `（超出上限 ${deferred.length} 款这次只做关键词）` : ''}；`
      + `预计 ${etaMin} 分钟（${speed ? `上次实测每款 ${speed.effSeconds} 秒，单次请求 ${speed.latency} 秒，并发 ${speed.concurrency}` : `没测过，按单款 6 秒、并发 ${config.llm.concurrency} 估`}）${local ? '' : `，约 ¥${est.yuan}`}${minutes > 0 ? `，本次最多跑 ${minutes} 分钟` : ''}`
      + `${llm.visionConfigured ? `；图片${{ inline: '直接放进请求', host: '先传图床', url: '给原链接' }[transport()]}` : '；没有配置视觉模型，只做了关键词打标'}`);

    const conv = adaptive && groupOf ? createConvergence({ axes: (toVision[0]?.tx || taxonomies.getDefault()).core }) : null;
    const stats = { done: 0, failed: 0, cached: 0, timedOut: 0, converged: 0, rechecked: 0, recheckFixed: 0, modelSeconds: 0, modelCalls: 0, outputTokens: 0 };
    const perGroup = {};
    const toRecheck = [];
    const t0 = Date.now();
    let lastLog = Date.now();
    const progressLog = (force = false) => {
      if (!force && Date.now() - lastLog < 30_000 && stats.done % 10 !== 0) return;
      lastLog = Date.now();
      const elapsed = (Date.now() - t0) / 1000;
      const per = stats.done ? elapsed / stats.done : secPer;
      const left = toVision.length - stats.done - stats.timedOut - stats.converged;
      const tps = llm.status().tokensPerSecond;
      ctx.log(`${label}看图 ${stats.done}/${toVision.length}：平均 ${per.toFixed(1)} 秒/款${stats.modelCalls ? `，每款输出约 ${Math.round(stats.outputTokens / stats.modelCalls)} token` : ''}${tps ? `，${tps} token/秒` : ''}，缓存命中 ${stats.cached}，失败 ${stats.failed}；剩 ${Math.max(0, left)} 款约 ${Math.max(0, Math.round((left * per) / 60))} 分钟`);
    };

    await mapPool(toVision, config.llm.concurrency, async ({ item, text, prev, tx }) => {
      ctx.checkCancel();
      const g = groupOf ? groupOf(item) : '';
      const pg = groupOf ? (perGroup[g] ||= { vision: 0, converged: false }) : null;
      if (Date.now() > deadline) { stats.timedOut += 1; saveTags(item, prev, 'text'); return; }
      if (conv?.converged(g)) { stats.converged += 1; saveTags(item, prev, 'text'); return; }
      try {
        const fields = planFields(text, { tx });
        const r = await visionTag({ imageUrl: getImage(item), title: getTitle(item), description: getDescription(item), text, fields, signal: ctx.signal, tx, space: brandSpaceFor(ctx.job) });
        if (r.cached) stats.cached += 1; else { stats.modelCalls += 1; stats.modelSeconds += r.seconds || 0; stats.outputTokens += r.outputTokens || 0; }
        const merged = mergeTags(text, r.tags, prev, null, tx);
        saveTags(item, merged, 'vision');
        if (pg) pg.vision += 1;
        if (conv && conv.add(g, merged) && !pg.converged) { pg.converged = true; ctx.log(`${g}：看了 ${conv.info(g).n} 款，各轴分布已稳定（最大变化 ${conv.info(g).shift}），这个品牌不再看图`); }
        if (recheck && recheckPlan(merged, tx).length) toRecheck.push({ item, text, merged, tx });
      } catch (error) {
        stats.failed += 1;
        ctx.log(`看图失败 ${String(getTitle(item)).slice(0, 40)}：${error.message}`, 'WARN');
        saveTags(item, prev, 'text');
        const isImgErr = /下载图片失败|Ego 浏览器兜底失败/.test(error.message);
        if (!isImgErr && /NOT_CONFIGURED|HTTP 401|HTTP 403|LLM_REASONING_OVERFLOW|LMSTUDIO_IMAGE_URL|IMAGE_HOST_NOT_CONFIGURED/.test(error.message)) throw error;
      }
      stats.done += 1;
      ctx.progress(stats.done, toVision.length, `${label}看图 ${stats.done}/${toVision.length}`);
      progressLog();
    }, { signal: ctx.signal });
    if (toVision.length) progressLog(true);
    const firstPhaseSeconds = (Date.now() - t0) / 1000;

    // 复核轮：只问争议的轴，输出很短
    if (toRecheck.length) {
      ctx.log(`${label}：${toRecheck.length} 款有几个核心轴模型拿不准，用大图复核这几个轴`);
      await mapPool(toRecheck, config.llm.concurrency, async ({ item, text, merged, tx }) => {
        ctx.checkCancel();
        if (Date.now() > deadline) return;
        const plan = recheckPlan(merged, tx);
        try {
          const r = await recheckTag({ imageUrls: getImages(item).filter(Boolean), title: getTitle(item), description: getDescription(item), plan, signal: ctx.signal, tx, text, space: brandSpaceFor(ctx.job) });
          const next = mergeTags(text, null, merged, r.tags, tx);
          stats.rechecked += 1;
          if (plan.some((p) => next.axes[p.axis]?.value !== merged.axes[p.axis]?.value)) stats.recheckFixed += 1;
          saveTags(item, next, 'vision');
        } catch (error) {
          ctx.log(`复核失败 ${String(getTitle(item)).slice(0, 40)}：${error.message}`, 'WARN');
          if (/HTTP 401|HTTP 403|LLM_REASONING_OVERFLOW/.test(error.message)) throw error;
        }
      }, { signal: ctx.signal });
      ctx.log(`${label}：复核 ${stats.rechecked} 款，其中 ${stats.recheckFixed} 款改了结果`);
    }

    // 记下实测速度（只在真正调了模型的款数够多时），下次估时间用
    if (stats.modelCalls >= 5) {
      const effSeconds = Math.round((firstPhaseSeconds / stats.modelCalls) * 10) / 10;
      store.setSetting('vtag2:speed', { effSeconds, latency: Math.round((stats.modelSeconds / stats.modelCalls) * 10) / 10, concurrency: config.llm.concurrency, samples: stats.modelCalls, at: new Date().toISOString() });
    }
    if (stats.timedOut) ctx.log(`${label}：到了 ${minutes} 分钟上限，还有 ${stats.timedOut} 款没看图，下次再跑会接着看（看过的不重看）`);
    return {
      textOnly: textOnly.length, vision: stats.done, visionFailed: stats.failed, cached: stats.cached, timedOut: stats.timedOut, converged: stats.converged,
      rechecked: stats.rechecked, recheckFixed: stats.recheckFixed, remaining: deferred.length + stats.timedOut, estimate: { ...est, minutes: etaMin }, perGroup,
    };
  }

  // ---------- 步骤 1 品牌 ----------
  runner.register('brand.import', {
    title: '导入品牌商品', lane: 'local',
    async run(ctx) {
      const { file, text, label } = ctx.params;
      const content = text || readFileSync(file, 'utf8');
      if (isLfsPointer(content)) throw new Error(lfsHint(label || basename(file || '') || '这个文件'));
      const rows = parseBrandProducts(content);
      if (!rows.length) throw new Error(`${label || '文件'}里没读到品牌商品行：要有 brand（或 site）和 商品名（或 product_name / title）两列，例如 P5 的 p5_brand_products.csv、WorkBuddy 的 products.csv`);
      const byBrand = new Map();
      for (const row of rows) {
        let brand = repo.getBrandByName(row.brand);
        if (!brand) brand = repo.upsertBrand({ name: row.brand, source: 'brand-products-import', meta: { code: row.brandCode } });
        repo.upsertBrandProduct(brand.id, row);
        byBrand.set(brand.id, brand.name);
      }
      for (const [id] of byBrand) {
        const b = repo.getBrand(id);
        const prices = repo.brandPrices(id);
        repo.upsertBrand({ id, priceMin: prices.length ? Math.min(...prices) : null, priceMax: prices.length ? Math.max(...prices) : null, meta: { ...b.meta, productMedian: median(prices), productCount: prices.length }, ...(b.medianPrice == null ? { medianPrice: median(prices) } : {}) });
      }
      return { summary: `导入 ${rows.length} 款，涉及 ${byBrand.size} 个品牌`, products: rows.length, brands: byBrand.size };
    },
  });

  // ---------- 步骤 1 品牌官网：识别站点 → 采集连衣裙目录 → 每次和上次比（站点监控） ----------
  const sites = deps.brandSites || createBrandSites();
  /** 识别官网：平台、连衣裙类目、币种、是不是被拦。人工指定过的类目保留。 */
  async function probeBrand(ctx, brand) {
    if (!brand.url) throw new Error(`${brand.name} 没填官网地址`);
    const category = inferBrandCategory(brand);
    const found = await sites.probe(brand.url, { signal: ctx.signal, category });
    const old = brand.meta?.site || {};
    const site = { ...found, publicBase: found.origin, ...(old.manual && old.collection ? { collection: old.collection, manual: true } : {}) };
    // 直连读不了（被拦 / 不是 Shopify）：走浏览器路线，类目页地址用已知的或人工填的
    const http = site.platform === 'shopify' && site.collection && !site.blocked;
    const listing = old.listingManual ? old.listing : KNOWN_LISTINGS[new URL(site.origin).host] || null;
    site.listing = listing;
    site.listingManual = Boolean(old.listingManual);
    site.route = http ? 'http' : listing?.listUrl ? 'browser' : '';
    const catLabel = category === 'swimwear' ? '泳装' : category === 'sportswear' ? '运动服饰' : '连衣裙';
    if (!http) site.note = listing?.listUrl
      ? `${site.blocked ? `服务器直连被拦（${site.blocked}）` : `不是直连 Shopify 站（${site.platform || '未知平台'}）`}，用主机上的 Ego Lite 浏览器读类目页`
      : `${site.note}；在「改」里填${catLabel}类目页地址后走浏览器路线`;
    repo.upsertBrand({ id: brand.id, meta: { ...(repo.getBrand(brand.id).meta || {}), site } });
    ctx.log(`${brand.name}：${site.platform || '未知平台'}${site.collection ? `，${catLabel}类目 ${site.collection.handle}（${site.collection.title}）` : ''}${site.currency ? `，币种 ${site.currency}` : ''}${site.note ? `；${site.note}` : ''}`, site.blocked || !site.collection ? 'WARN' : 'INFO');
    return site;
  }
  const countEvents = (events) => Object.fromEntries(Object.keys(EVENT_KINDS).map((k) => [k, events.filter((e) => e.kind === k).length]).filter(([, n]) => n));
  const eventLine = (counts) => Object.entries(counts).map(([k, n]) => `${EVENT_KINDS[k]} ${n}`).join('、');

  runner.register('brand.probe', {
    title: '识别品牌官网（平台、连衣裙类目）', lane: 'web',
    async run(ctx) {
      const brands = (ctx.params.brandIds || []).map((id) => repo.getBrand(id)).filter(Boolean);
      const lines = [];
      for (const [i, brand] of brands.entries()) {
        ctx.checkCancel();
        try {
          const site = await probeBrand(ctx, brand);
          lines.push(`${brand.name}：${site.collection ? site.collection.handle : site.blocked ? `被拦（${site.blocked}）` : site.platform || '没认出'}`);
        } catch (error) {
          ctx.log(`${brand.name} 识别失败：${error.message}`, 'WARN');
          lines.push(`${brand.name}：失败`);
        }
        ctx.progress(i + 1, brands.length, brand.name);
      }
      return { summary: lines.join('；') || '没有品牌' };
    },
  });

  /**
   * 采集一个品牌的官网连衣裙目录（也是一次监控快照）。返回 { status, products, available, counts, note }。
   * 第一次采集只建底；之后每次和上一次快照比，记下上新 / 下架 / 降价 / 涨价 / 尺码售罄 / 补货。
   */
  const brandSpaceFor = (job) => {
    const user = job.createdBy ? store.getUserByUsername(job.createdBy) : null;
    return user ? `${config.ego.spacePrefix}u-${user.slug}-brands` : `${config.ego.spacePrefix}-brands`;
  };
  /** 浏览器路线：Ego Lite 打开类目页读商品（Shopify 站再在页面里调 products.json 拿尺码有货）。返回 { items, skipped, method } 或 { error, blocked }。 */
  async function collectViaBrowser(ctx, brand, site, listing) {
    ctx.log(`${brand.name}：用主机上的 Ego Lite 打开 ${listing.listUrl}${listing.pages > 1 ? `（最多 ${listing.pages} 页）` : ''}`);
    let out;
    try {
      out = await ego.brandCatalog({ taskSpace: brandSpaceFor(ctx.job), background: true, url: listing.listUrl, pages: listing.pages || 1, pageParam: listing.pageParam || '', scrolls: listing.scrolls ?? 8, shopifyHandle: listing.shopifyHandle || '', cookies: listing.cookies || [] });
    } catch (error) {
      return { error: `浏览器路线没跑通：${error.message}` };
    }
    const pages = out?.pages || [];
    const blocked = pages.find((x) => x.blocked)?.blocked || '';
    ctx.log(`${brand.name} 浏览器读到：${pages.map((x) => `第 ${x.n} 页 ${x.items.length} 款${x.via ? `（${x.via}）` : ''}${x.blocked ? `，被拦 ${x.blocked}` : ''}`).join('；') || '没有页面'}`);
    const category = site.category || inferBrandCategory(brand);
    if (listing.shopifyHandle && out?.shopify?.products?.length) {
      const products = out.shopify.products;
      const items = products.filter((x) => isProductForCategory(x, category)).map((x) => normalizeShopify(x, { base: site.origin, currency: 'USD', collection: listing.shopifyHandle }));
      return { items, skipped: products.length - items.length, method: 'browser-shopify' };
    }
    if (listing.shopifyHandle && out?.shopify?.error) ctx.log(`${brand.name} 页面里调 products.json 没成：${out.shopify.error}，改用页面上的商品格子`, 'WARN');
    const raw = pages.flatMap((x) => x.items.map((it) => normalizeBrowserItem(it, { via: x.via })));
    const items = raw.filter((i) => (category === 'dress' ? looksLikeDress(i.title) : isRealProduct({ title: i.title })));
    if (!items.length) return { error: blocked ? `浏览器打开也被拦（${blocked}）：在主机的 Ego Lite 里手动打开一次官网、过了验证再采` : '类目页上没读到商品：核对类目页地址，或者页面改版了', blocked };
    return { items, skipped: raw.length - items.length, method: `browser-${pages[0]?.via || 'page'}` };
  }

  async function collectBrand(ctx, brand, { bestSellers = true, maxPages = 40 } = {}) {
    let site = brand.meta?.site;
    if (!site?.platform || ctx.params.reprobe) site = await probeBrand(ctx, brand);
    const viaBrowser = site.route === 'browser' || (site.route !== 'http' && !(site.platform === 'shopify' && site.collection && !site.blocked));
    const runId = repo.startBrandRun(brand.id, { jobId: ctx.job.id, method: viaBrowser ? 'browser' : 'shopify-json' });
    const done = (status, extra = {}) => { repo.finishBrandRun(runId, { status, ...extra }); return { status, ...extra }; };
    let items;
    let skipped = 0;
    let method = 'shopify-json';
    let rankOf = new Map();
    const browser = async (listing, { fallbackFromBlocked = false } = {}) => {
      const r = await collectViaBrowser(ctx, brand, site, listing);
      if (r.error) { ctx.log(`${brand.name}：${r.error}`, 'WARN'); return done((r.blocked || fallbackFromBlocked) ? 'blocked' : 'failed', { note: r.error }); }
      ({ items, skipped, method } = r);
      return null;
    };
    if (viaBrowser) {
      let targetListing = site.listing?.listUrl ? site.listing : null;
      let isAutoFallback = false;
      if (!targetListing && config.ego?.enabled !== false && brand.url) {
        const category = site.category || inferBrandCategory(brand);
        const catSlug = category === 'swimwear' ? 'swimwear' : category === 'sportswear' ? 'activewear' : 'dresses';
        const u = new URL(/^https?:\/\//i.test(brand.url) ? brand.url : `https://${brand.url}`);
        const hasSubPath = u.pathname && u.pathname !== '/';
        const listUrl = hasSubPath
          ? u.toString()
          : (site.platform === 'shopify' ? `${site.origin}/collections/${catSlug}` : u.toString());
        targetListing = { listUrl, pages: 2, scrolls: 4, ...(site.platform === 'shopify' ? { shopifyHandle: catSlug } : {}) };
        isAutoFallback = true;
        ctx.log(`${brand.name} 直连不可用，自动切到浏览器路线（${listUrl}）`);
      }
      if (!targetListing) {
        const note = site.note || '还没有类目页地址';
        ctx.log(`${brand.name}：${note}`, 'WARN');
        return done(site.blocked ? 'blocked' : 'skipped', { note });
      }
      const stop = await browser(targetListing, { fallbackFromBlocked: isAutoFallback && Boolean(site.blocked) });
      if (stop) return stop;
    } else {
      try {
        const category = site.category || inferBrandCategory(brand);
        const fetched = await sites.fetchShopify(site, { maxPages, signal: ctx.signal, category, onPage: (page, n) => ctx.log(`${brand.name} 第 ${page} 页，累计 ${n} 款`) });
        ({ items, skipped } = fetched);
      } catch (error) {
        if (!(error instanceof SiteBlocked)) throw error;
        // Shopify 站直连中途被拦（Cloudflare / 限流）：换浏览器路线，在页面里调同一个接口
        ctx.log(`${brand.name} 直连被拦：${error.message}，改用浏览器路线`, 'WARN');
        const listing = { listUrl: `${site.origin}/collections/${site.collection.handle}`, shopifyHandle: site.collection.handle, pages: 1, scrolls: 2 };
        repo.upsertBrand({ id: brand.id, meta: { ...(repo.getBrand(brand.id).meta || {}), site: { ...site, blocked: error.by || `HTTP ${error.status}`, route: 'browser', listing: site.listingManual ? site.listing : listing } } });
        const stop = await browser(site.listingManual ? site.listing : listing);
        if (stop) return stop;
      }
    }
    const catLabel = (site.category || inferBrandCategory(brand)) === 'swimwear' ? '泳装' : (site.category || inferBrandCategory(brand)) === 'sportswear' ? '运动服饰' : '连衣裙';
    if (!items.length) return done('empty', { note: `类目里没有${catLabel}（跳过 ${skipped} 款非${catLabel}）` });
    if (bestSellers && method === 'shopify-json') {
      try {
        const order = await sites.bestSellers(site, { known: new Set(items.map((i) => i.raw.handle)), signal: ctx.signal });
        rankOf = new Map(order.map((h, i) => [h, i + 1]));
        if (order.length) ctx.log(`${brand.name} 畅销排序读到 ${order.length}/${items.length} 款`);
      } catch (error) { ctx.log(`${brand.name} 畅销排序没读到：${error.message}`, 'WARN'); }
    }
    const currency = (() => { const c = {}; for (const i of items) c[i.currency || 'USD'] = (c[i.currency || 'USD'] || 0) + 1; return Object.entries(c).sort((a, b) => b[1] - a[1])[0][0]; })();
    const fetched = { skipped };
    const at = new Date().toISOString();
    const prev = repo.lastBrandSnapshot(brand.id);
    const snaps = items.map((it) => snapshotOf(it, rankOf.get(it.raw.handle) ?? null));
    const cur = new Map(snaps.map((x) => [x.externalId, x]));
    const events = diffSnapshots(prev, cur);
    const regular = items.map((i) => i.regularPrice).filter((x) => x != null);
    const median = medianOf(regular);
    let gone = [];
    let retired = 0;
    store.transaction(() => {
      for (const it of items) repo.saveCatalogItem(brand.id, it, { at, rank: rankOf.get(it.raw.handle) ?? null });
      gone = repo.markCatalogGone(brand.id, items.map((i) => i.externalId), at);
      retired = repo.retireImported(brand.id, items.map((i) => i.externalId), at);
      repo.saveBrandSnapshot(brand.id, runId, snaps, at);
      repo.addBrandEvents(brand.id, runId, events, at);
      const b = repo.getBrand(brand.id);
      const meta = { ...(b.meta || {}), site: { ...(b.meta?.site || site), ...(method === 'shopify-json' ? { blocked: '' } : {}) }, catalog: { at, method, products: items.length, available: items.filter((i) => i.available).length, onSale: items.filter((i) => i.onSale).length, median, currency, ranked: rankOf.size, sizes: method === 'shopify-json' || method === 'browser-shopify' } };
      // 中位价用官网实测的正价中位数（种子清单里的报告值留在 meta.seedMedian；人工改过的不覆盖）
      const auto = b.meta?.medianSource !== 'manual' && median != null && currency === 'USD' && (method !== 'shopify-json' || (site.currency || 'USD') === 'USD');
      // 报告值只留种子清单里的（找新品牌加进来的、已经是官网实测的不算“报告”）
      if (auto && b.meta?.seedMedian == null && b.medianPrice != null && !b.meta?.medianSource) meta.seedMedian = b.medianPrice;
      if (auto) { meta.medianSource = 'site'; meta.productMedian = median; }
      // 自动按该品牌官网全部商品归类到 EchoTik 真实一/二/三级服装类目（默认阈值：>=5 款且占比 >=10%）
      const cls = classifyBrandFromProducts(repo.listBrandProducts(brand.id, { limit: 5000 }));
      if (cls.allIds.length) {
        meta.echotikCategories = cls.categories.slice(0, 12);
        meta.echotikCategoryIds = cls.allIds;
        meta.echotikClassifiedAt = at;
      }
      repo.upsertBrand({ id: brand.id, priceMin: Math.min(...regular), priceMax: Math.max(...regular), ...(auto ? { medianPrice: median } : {}), meta });
    });
    const counts = countEvents(events);
    const available = items.filter((i) => i.available).length;
    if (currency !== 'USD') ctx.log(`${brand.name} 价格是 ${currency}（官网按主机出口 IP 换了币种），中位价不更新`, 'WARN');
    ctx.log(`${brand.name}：${items.length} 款（${method === 'shopify-json' ? '' : '浏览器路线，'}有货 ${available}，跳过非${catLabel} ${fetched.skipped}），正价中位 ${currency === 'USD' ? '$' : `${currency} `}${median}${prev.size ? `；比上次：${eventLine(counts) || '没有变化'}` : '；第一次采集，建好底，下次开始记变化'}${gone.length && !prev.size ? `；${gone.length} 款之前在、这次没看到` : ''}${retired ? `；之前导入的 ${retired} 款官网上已经没有，记为下架（设计语言还算它们，满 ${LANGUAGE_WINDOW_DAYS} 天后不再算）` : ''}`);
    return done('done', { products: items.length, available, counts, note: prev.size ? '' : 'first' });
  }

  runner.register('brand.collect', {
    title: '采集品牌官网（连衣裙目录 + 变化监控）', lane: 'web',
    async run(ctx) {
      const brands = (ctx.params.brandIds || []).map((id) => repo.getBrand(id)).filter(Boolean);
      if (!brands.length) return { summary: '没有品牌' };
      const parts = [];
      const fresh = [];
      for (const [i, brand] of brands.entries()) {
        ctx.checkCancel();
        ctx.progress(i, brands.length, brand.name);
        try {
          const before = repo.brandStats()[brand.id]?.products || 0;
          const r = await collectBrand(ctx, brand, { bestSellers: ctx.params.bestSellers !== false, maxPages: Number(ctx.params.maxPages) || 40 });
          const afterSt = repo.brandStats()[brand.id] || {};
          const added = (afterSt.products || 0) - before;
          const hasUntagged = (afterSt.products || 0) > (afterSt.tagged || 0);
          if (added > 0 || (ctx.params.tagUntagged && hasUntagged)) fresh.push(brand.id);
          parts.push(r.status === 'done' ? `${brand.name} ${r.products} 款${r.counts && Object.keys(r.counts).length ? `（${eventLine(r.counts)}）` : ''}` : `${brand.name} ${{ blocked: '被拦', failed: '没采到', empty: '没有目标品类商品' }[r.status] || '跳过'}`);
        } catch (error) {
          if (ctx.signal?.aborted) throw error;
          ctx.log(`${brand.name} 采集失败：${error.message}`, 'ERROR');
          parts.push(`${brand.name} 失败`);
        }
      }
      ctx.progress(brands.length, brands.length, '完成');
      repo.pruneBrandSnapshots();
      // 采到新款（或有未打标商品）的品牌接着打标（打完自动算设计语言、重建矩阵）；如果都已打标但还没算语言，顺手直接补算
      const needLangOnly = [];
      for (const b of brands) {
        if (fresh.includes(b.id)) continue;
        const cur = repo.getBrand(b.id);
        const st = repo.brandStats()[b.id] || {};
        if (ctx.params.tagUntagged && (st.tagged || 0) >= 10 && !cur?.language?.affinity) needLangOnly.push(b.id);
      }
      if (ctx.params.tag && fresh.length) {
        runner.enqueue('brand.tag', { projectId: ctx.job.projectId || '', params: { brandIds: fresh, limit: Number(ctx.params.tagLimit) || 80 }, createdBy: ctx.job.createdBy, dedupe: true });
        ctx.log(`${fresh.length} 个品牌待打标，已自动排队打标（打完自动算语言并重建矩阵）`);
      }
      if (needLangOnly.length) {
        const project = ctx.job.projectId ? repo.getProject(ctx.job.projectId) : null;
        const lang = updateBrandLanguages(ctx, needLangOnly, { project });
        if (lang.done.length) rebuildMatrixFor(ctx, project);
      }
      return { summary: parts.join('；'), freshBrands: fresh };
    },
  });

  runner.register('brand.crawl', {
    title: '采集品牌官网商品（P5 脚本）', lane: 'python',
    async run(ctx) {
      const dir = await ensureSkill('P5_采集脚本_干净版（claude）', 'P5_采集脚本', join(config.repoDataDir, '1品牌设计语言', 'claude脚本', 'P5_采集脚本_干净版（claude）.zip'));
      const out = join(paths.data, 'brand-crawl', ctx.job.id);
      mkdirSync(out, { recursive: true });
      const only = (ctx.params.codes || []).join(',');
      ctx.log(`运行 02_products.py ${only ? `--only ${only}` : '（全部品牌）'}，输出 ${out}`);
      await runPython({ bin: config.python.bin, script: join(dir, '02_products.py'), args: [...(only ? ['--only', only] : []), '--browser', ctx.params.browser || 'auto', ...(ctx.params.limit ? ['--limit', ctx.params.limit] : [])], cwd: dir, env: { P5_OUT: out, P5_SKIP_INSTALL: '1' }, timeoutMs: config.python.timeoutMs, signal: ctx.signal, onLine: (l, level) => ctx.log(l, level) });
      const csv = join(out, 'p5_brand_products.csv');
      if (!existsSync(csv)) throw new Error('脚本跑完了但没找到 p5_brand_products.csv');
      const rows = parseBrandProducts(readFileSync(csv, 'utf8'));
      for (const row of rows) {
        const brand = repo.getBrandByName(row.brand) || repo.upsertBrand({ name: row.brand, source: 'p5-crawl' });
        repo.upsertBrandProduct(brand.id, row);
      }
      return { summary: `采集到 ${rows.length} 款`, products: rows.length };
    },
  });

  runner.register('brand.tag', {
    title: '品牌商品打标', lane: 'llm',
    async run(ctx) {
      const brands = (ctx.params.brandIds || []).map((id) => repo.getBrand(id)).filter(Boolean);
      if (!brands.length) return { summary: '没有品牌' };
      // 只打“现在的品牌”：在售 + 近一年下架的；在售的先打
      const items = brands.flatMap((b) => repo.listBrandProducts(b.id).filter((p) => inLanguageWindow(p)).sort((x, y) => catalogOrder(x) - catalogOrder(y)).map((p) => ({ ...p, brandName: b.name })));
      const brandById = new Map(brands.map((b) => [b.id, b]));
      const r = await tagItems(ctx, items, {
        label: brands.length === 1 ? brands[0].name : `${brands.length} 个品牌`, limitVision: Number(ctx.params.limit ?? 80), minutes: Number(ctx.params.minutes || 0), force: Boolean(ctx.params.force),
        groupOf: (p) => p.brandName, adaptive: ctx.params.adaptive !== false && !ctx.params.force,
        getImage: (p) => p.imageUrl, getImages: (p) => [p.imageUrl, ...(p.images || [])].filter((u, i, a) => u && a.indexOf(u) === i), getTitle: (p) => p.title, getDescription: (p) => p.description, getTags: (p) => p.tags,
        saveTags: (p, tags, source) => repo.setBrandProductTags(p.id, tags, source),
        // 品牌商品不属于某个项目：指定了库就用它，否则优先按品牌真实 EchoTik 类目选库（sportswear / swimwear / dress），再兜底标题识别
        getTaxonomy: (p) => {
          if (ctx.params.taxonomy) return taxonomies.resolve({ id: ctx.params.taxonomy });
          const b = brandById.get(p.brandId);
          const inferred = b ? inferBrandCategory(b) : '';
          if (inferred && inferred !== 'dress') return taxonomies.resolve({ id: inferred, title: p.title });
          return taxonomies.resolve({ title: p.title });
        },
      });
      const parts = brands.map((b) => { const g = r.perGroup[b.name]; return `${b.name}：看图 ${g?.vision || 0}${g?.converged ? '（分布已稳定）' : ''}`; });
      // 打完标接着算设计语言（本地计算、不花钱），再重建当前项目的矩阵：lang_k、机会格、名单都靠它
      let lang = null;
      if (ctx.params.language !== false) {
        const project = ctx.job.projectId ? repo.getProject(ctx.job.projectId) : null;
        lang = updateBrandLanguages(ctx, brands.map((b) => b.id), { project, taxonomyId: ctx.params.taxonomy });
        if (lang.done.length && !ctx.params.stopAfterTwo) rebuildMatrixFor(ctx, project);
      }
      const langNote = lang ? (lang.done.length ? `；设计语言已更新 ${lang.done.length} 个品牌` : '；设计语言没更新（样本不够 10 款或是导入画像）') : '';
      return { summary: `${parts.join('；')}${r.cached ? `；缓存 ${r.cached}` : ''}${r.rechecked ? `；复核 ${r.rechecked}` : ''}${r.timedOut ? `；到时间上限，剩 ${r.timedOut} 款` : ''}${langNote}`, ...r, languageUpdated: lang?.done || [] };
    },
  });

  /**
   * 用打过标的品牌商品算设计语言。基线（“市场上普遍什么样”）用项目里的 TK 款，没有项目用全部商品；
   * 只拿同一个品类库打出来的标签比（旧数据没记库，当默认库）。导入的画像（例如 BuddyLove匹配结果.csv）不覆盖，除非 overwriteImported。
   */
  function updateBrandLanguages(ctx, brandIds, { project = null, taxonomyId, overwriteImported = false } = {}) {
    const defaultTx = project ? projectTaxonomy(project) : taxonomies.resolve({ id: taxonomyId });
    const done = [];
    for (const id of brandIds) {
      const brand = repo.getBrand(id);
      if (!brand) continue;
      // 未指定项目且未指定 taxonomyId 时，按品牌真实类目选对应标签库（防止运动/泳装被默认当 dress 过滤光）
      const tx = (!project && !taxonomyId) ? taxonomies.resolve({ id: inferBrandCategory(brand) }) : defaultTx;
      const sameLib = (t) => t?.axes && (t.taxonomy || taxonomies.getDefault().id) === tx.id;
      const baseline = (project ? repo.listProjectProducts(project.id) : repo.listAllProducts({ limit: 3000 })).map((p) => p.tags).filter(sameLib);
      if (brand.language?.source === 'imported-scored-rows' && !overwriteImported) { ctx.log(`${brand.name} 用的是导入的画像，没自动重算（要改用打标结果：点这个品牌的「算语言」，确认覆盖）`); continue; }
      const all = repo.listBrandProducts(id);
      const tags = all.filter((p) => inLanguageWindow(p)).map((p) => p.tags).filter((t) => sameLib(t) && Object.keys(t.axes).length);
      const aged = all.length - all.filter((p) => inLanguageWindow(p)).length;
      if (aged) ctx.log(`${brand.name}：${aged} 款下架超过 ${LANGUAGE_WINDOW_DAYS} 天，不算进设计语言`);
      if (tags.length < 10) { ctx.log(`${brand.name} 用「${tx.name}」库打过标的商品只有 ${tags.length} 款，不到 10 款，设计语言先不算`, 'WARN'); continue; }
      const language = computeLanguage(tags, { brand: brand.name, baselineTags: baseline, tx });
      repo.setBrandLanguage(id, language);
      done.push(`${brand.name}（${tags.length} 款）`);
      ctx.log(`${brand.name} 设计语言：签名 DNA ${language.classes.dna.map((i) => i.value).join('、') || '无'}`);
    }
    return { done };
  }
  /** 设计语言变了，项目的矩阵跟着重建（项目里有商品才排；同样的重建已经在排队就不重复排）。 */
  function rebuildMatrixFor(ctx, project) {
    if (!project || !repo.countProjectProducts(project.id).kept) return null;
    ctx.log('设计语言有更新，排队重建这个项目的矩阵（lang_k、机会格、名单）');
    return runner.enqueue('matrix.build', { projectId: project.id, params: { after: 'brand.language' }, createdBy: ctx.job.createdBy, dedupe: true });
  }

  runner.register('brand.language', {
    title: '计算品牌设计语言', lane: 'local',
    async run(ctx) {
      const project = ctx.job.projectId ? repo.getProject(ctx.job.projectId) : null;
      const { done } = updateBrandLanguages(ctx, ctx.params.brandIds || [], { project, taxonomyId: ctx.params.taxonomy, overwriteImported: ctx.params.overwriteImported });
      if (done.length && ctx.params.rebuild !== false) rebuildMatrixFor(ctx, project);
      return { summary: done.length ? `已更新 ${done.join('、')}` : '没有可计算的品牌' };
    },
  });

  /** 这个品牌的设计语言能不能给当前品类复用：要算出过亲和度，且是同一标签库（早期导入画像没记库，只按它导入时的连衣裙用）。 */
  const usableBrandLanguage = (brand, tx) => {
    const l = brand?.language;
    if (!l?.affinity || !Object.keys(l.affinity).length) return false;
    return l.taxonomy ? l.taxonomy === tx.id : tx.id === 'dress';
  };

  /** 一键步骤 1：检查项目品牌的已有语言（同品类直接复用），缺商品的采官网、缺标签的补打标，再算设计语言。 */
  runner.register('brand.prepare-language', {
    title: '准备品牌设计语言（一键第 1 步）', lane: 'web',
    async run(ctx) {
      const project = repo.getProject(ctx.job.projectId);
      if (!project) throw new Error('项目不存在');
      const tx = projectTaxonomy(project);
      if (!tx) throw new Error('项目还没有可用的标签库');
      const ids = [...new Set(project.brandIds || [])];
      if (!ids.length) throw new Error('项目还没有选品牌（步骤 1）');
      // 一键流程复用已有第 2 步数据：项目里已有筛选保留且全部打标的商品（例如官方导出表导入过），不重新采榜/重新打标
      if (ctx.params.workflow12) {
        const counts = repo.countProjectProducts(project.id);
        const langReady = ids.filter((id) => { const b = repo.getBrand(id); return b && usableBrandLanguage(b, tx); }).length;
        if (counts.kept > 0 && counts.tagged >= counts.kept && langReady > 0) {
          ctx.log(`复用项目已有第 2 步数据：保留 ${counts.kept} 款，已打标 ${counts.tagged} 款；不重新采榜`);
          return {
            summary: `复用已有数据完成第 2 步：保留 ${counts.kept} 款、已打标 ${counts.tagged} 款（主图本地缓存 ${counts.covers} 张），未重新采榜；品牌设计语言沿用已有 ${langReady}/${ids.length}`,
            reuseExisting: true, kept: counts.kept, tagged: counts.tagged, covers: counts.covers, langReady, brandTotal: ids.length,
          };
        }
      }
      const done = new Set(ctx.result.doneBrands || []);
      const ready = [];
      const missing = [];
      let reused = 0;
      for (const [i, id] of ids.entries()) {
        ctx.checkCancel();
        const brand = repo.getBrand(id);
        if (!brand) { missing.push({ id, name: id, reason: '品牌不存在' }); continue; }
        ctx.progress(i, ids.length, brand.name);
        if (usableBrandLanguage(brand, tx)) {
          ready.push(brand.name);
          reused += 1;
          if (!done.has(id)) { done.add(id); ctx.setResult({ doneBrands: [...done] }); }
          continue;
        }
        if (done.has(id)) { ready.push(brand.name); continue; }
        try {
          let items = repo.listBrandProducts(id).filter((p) => inLanguageWindow(p));
          if (!items.length) {
            ctx.log(`${brand.name} 还没有可用的品牌商品，自动采官网`);
            const r = await collectBrand(ctx, brand, { bestSellers: true, maxPages: 40 });
            if (r.status === 'blocked') { missing.push({ id, name: brand.name, reason: `官网采集被拦：${r.note || '需要在 Ego Lite 里处理验证'}`, blocked: true }); continue; }
            if (r.status !== 'done') { missing.push({ id, name: brand.name, reason: r.note || `官网采集结果：${r.status}` }); continue; }
            items = repo.listBrandProducts(id).filter((p) => inLanguageWindow(p));
          }
          if (!items.length) { missing.push({ id, name: brand.name, reason: '官网没有在售的目标品类商品' }); continue; }
          const tagItemsForBrand = items.sort((x, y) => catalogOrder(x) - catalogOrder(y)).map((p) => ({ ...p, brandName: brand.name }));
          const r = await tagItems(ctx, tagItemsForBrand, {
            label: brand.name,
            limitVision: Number(ctx.params.limit ?? Math.max(1000, tagItemsForBrand.length)), minutes: Number(ctx.params.minutes || 0), force: false,
            groupOf: (p) => p.brandName, adaptive: true,
            getImage: (p) => p.imageUrl, getImages: (p) => [p.imageUrl, ...(p.images || [])].filter((u, j, a) => u && a.indexOf(u) === j),
            getTitle: (p) => p.title, getDescription: (p) => p.description, getTags: (p) => p.tags,
            saveTags: (p, tags, source) => repo.setBrandProductTags(p.id, tags, source),
            getTaxonomy: () => tx,
          });
          if (r.remaining > 0 || r.visionFailed > 0) {
            missing.push({ id, name: brand.name, reason: `看图打标还没完成（剩 ${r.remaining} 款，失败 ${r.visionFailed} 款）`, blocked: true });
            continue;
          }
          const lang = updateBrandLanguages(ctx, [id], { project, taxonomyId: tx.id });
          if (!lang.done.length) {
            const tagged = repo.listBrandProducts(id).filter((p) => inLanguageWindow(p) && p.tags?.axes && Object.keys(p.tags.axes).length).length;
            missing.push({ id, name: brand.name, reason: `有效打标商品只有 ${tagged} 款，不到 10 款` });
            continue;
          }
          ready.push(brand.name);
          done.add(id);
          ctx.setResult({ doneBrands: [...done] });
        } catch (error) {
          if (error instanceof JobBlocked || error?.code === 'CANCELED' || ctx.signal?.aborted) throw error;
          if (/HTTP 401|HTTP 403|NOT_CONFIGURED|LLM_REASONING_OVERFLOW/.test(error.message)) throw new JobBlocked(`模型调用需要处理：${error.message}`);
          ctx.log(`${brand.name} 准备设计语言失败：${error.message}`, 'WARN');
          missing.push({ id, name: brand.name, reason: String(error.message || error).slice(0, 160) });
        }
      }
      ctx.progress(ids.length, ids.length, '完成');
      if (!ready.length) {
        const detail = missing.map((m) => `${m.name}：${m.reason}`).join('；') || '没有选中品牌';
        if (missing.some((m) => m.blocked)) throw new JobBlocked(`没有可用的品牌设计语言：${detail}`);
        throw new Error(`没有可用的品牌设计语言：${detail}`);
      }
      for (const m of missing) ctx.log(`${m.name} 这次没准备好设计语言（${m.reason}），先用已准备好的品牌继续`, 'WARN');
      const missNote = missing.length ? `；缺失 ${missing.length} 个：${missing.map((m) => `${m.name}（${m.reason}）`).join('、')}` : '';
      return {
        summary: `品牌设计语言可用 ${ready.length}/${ids.length}（复用已有 ${reused} 个）${missNote}`,
        readyBrands: ready, missingBrands: missing,
      };
    },
  });

  // ---------- 步骤 1 找新品牌：候选池 + 大模型推荐 + 粘贴的名单 → 逐个打开官网实测 ----------
  const siteRank = deps.siteRank || createSiteRank();
  /** 同一时间只让一个候选用 Ego Lite（浏览器只有一个任务空间）。 */
  let browserLock = Promise.resolve();
  const withBrowser = (fn) => { const run = browserLock.then(fn, fn); browserLock = run.catch(() => {}); return run; };
  const fillPrices = (info, items, method) => {
    const regular = items.map((i) => i.regularPrice).filter((x) => x != null);
    const cur = {};
    for (const i of items) cur[i.currency || 'USD'] = (cur[i.currency || 'USD'] || 0) + 1;
    Object.assign(info, {
      method, count: items.length, dresses: items.length, median: medianOf(regular), priceMin: regular.length ? Math.min(...regular) : null, priceMax: regular.length ? Math.max(...regular) : null,
      currency: Object.entries(cur).sort((a, b) => b[1] - a[1])[0]?.[0] || info.currency || 'USD',
      sample: items.filter((i) => i.imageUrl).slice(0, 4).map((i) => ({ title: i.title.slice(0, 80), price: i.price, url: i.url, imageUrl: i.imageUrl })),
    });
  };
  /**
   * 实测一个候选：识别官网 → Shopify 的读前两页（最多 500 款）算连衣裙正价中位数；
   * 直连读不了的（被拦 / 不是 Shopify）有类目页地址就用主机的 Ego Lite 抽样读一页。
   */
  async function checkLead(ctx, lead, { sitesImpl, browser }) {
    const info = { checkedAt: new Date().toISOString(), dead: false, platform: '', route: '', blocked: '', collection: '', currency: '', count: 0, dresses: 0, median: null, priceMin: null, priceMax: null, sample: [], method: '', sampled: false, checkNote: '' };
    const category = lead.info?.category || 'dresses';
    if (category !== 'dresses') {
      // 其他品类：这类品牌整店基本就是这个品类，整店抽样前 1000 款，去掉不相干的（宠物食品、男装童装、礼品卡）再算
      let store;
      try {
        store = await sitesImpl.sampleStore(lead.url, { maxPages: 4, signal: ctx.signal });
      } catch (error) {
        if (ctx.signal?.aborted) throw error;
        return { ...info, dead: true, checkNote: error.message.slice(0, 160) };
      }
      Object.assign(info, { platform: store.platform || '', blocked: store.blocked || '', currency: store.currency || '' });
      if (!store.products.length) {
        info.route = 'browser';
        info.checkNote = store.blocked ? `服务器直连被拦（${store.blocked}），要在浏览器里人工看价` : store.platform === 'shopify' ? 'Shopify 定制前端，服务器读不到商品，要在浏览器里人工看价' : `不是 Shopify 站（${store.platform || '未知平台'}），服务器读不到商品，要在浏览器里人工看价`;
        return info;
      }
      info.route = 'http';
      const items = categoryItems(category, store.products, { base: store.origin, currency: store.currency || 'USD' });
      fillPrices(info, items, 'shopify-store');
      info.storeProducts = store.products.length;
      info.checkNote = `${store.more ? '只读了前 1000 款；' : ''}${store.products.length - items.length ? `去掉不相干的 ${store.products.length - items.length} 款` : ''}`.replace(/；$/, '');
      return info;
    }
    let site;
    try {
      site = await sitesImpl.probe(lead.url, { signal: ctx.signal });
    } catch (error) {
      if (ctx.signal?.aborted) throw error;
      return { ...info, dead: true, checkNote: error.message.slice(0, 160) };
    }
    Object.assign(info, { platform: site.platform || '', blocked: site.blocked || '', currency: site.currency || '', collection: site.collection?.handle || '', checkNote: site.note || '' });
    if (site.platform === 'shopify' && site.collection && !site.blocked) {
      info.route = 'http';
      try {
        const f = await sitesImpl.fetchShopify({ ...site, publicBase: site.origin }, { maxPages: 2, signal: ctx.signal });
        fillPrices(info, f.items, 'shopify-json');
        info.checkNote = f.items.length >= 500 ? '只读了前 500 款' : '';
        return info;
      } catch (error) {
        if (!(error instanceof SiteBlocked)) throw error;
        info.blocked = error.by || `HTTP ${error.status}`;
      }
    }
    info.route = 'browser';
    const host = new URL(site.origin).host;
    const listing = lead.info?.listUrl ? { listUrl: lead.info.listUrl, pages: 1, scrolls: 4 }
      : KNOWN_LISTINGS[host] ? { ...KNOWN_LISTINGS[host], pages: 1, scrolls: 4 }
        : site.platform === 'shopify' ? { listUrl: `${site.origin}/collections/${site.collection?.handle || 'dresses'}`, shopifyHandle: site.collection?.handle || 'dresses', pages: 1, scrolls: 2 } : null;
    const why = site.blocked ? `服务器直连被拦（${site.blocked}）` : site.platform === 'shopify' ? 'Shopify 站，但服务器读不到目标品类（多半是定制前端）' : `不是 Shopify 站（${site.platform || '未知平台'}）`;
    if (!listing) { info.checkNote = `${why}，没有类目页地址：加进品牌库后在「改」里填，走浏览器路线`; return info; }
    info.listUrl = listing.listUrl;
    if (!browser.on) { info.checkNote = `${why}，要用浏览器核价（这次没开浏览器核价）`; return info; }
    const r = await withBrowser(() => collectViaBrowser(ctx, { name: lead.name }, { ...site, publicBase: site.origin }, listing));
    if (r.error) {
      info.checkNote = r.error;
      if (/浏览器路线没跑通/.test(r.error)) { browser.on = false; ctx.log(`Ego Lite 用不了（${r.error}），剩下的候选不再用浏览器核价`, 'WARN'); }
      return info;
    }
    fillPrices(info, r.items, r.method);
    info.sampled = true;
    info.checkNote = `浏览器抽样第一页 ${r.items.length} 款`;
    return info;
  }

  runner.register('brand.discover', {
    title: '找新品牌（候选实测官网）', lane: 'web',
    async run(ctx) {
      const p = { ...DEFAULT_DISCOVER, ...ctx.params };
      const sources = Array.isArray(p.sources) ? p.sources : DEFAULT_DISCOVER.sources;
      const threshold = Number(p.threshold) || 180;
      // 品类：all = 候选池全部品类；粘贴的名单按选的品类核（选 all 时按连衣裙）
      const cats = p.category === 'all' ? Object.keys(CATEGORIES) : [CATEGORIES[p.category] ? p.category : 'dresses'];
      const pasteCat = cats.length === 1 ? cats[0] : 'dresses';
      const tFor = (cat) => thresholdFor(cat, { threshold, thresholds: p.thresholds });
      const lib = libraryIndex(repo.listBrands());
      const pasted = sources.includes('paste') ? parseLeadText(p.text || '').map((x) => ({ ...x, category: pasteCat })) : [];
      const nameOnly = pasted.filter((x) => !x.key);
      // 1. 候选
      const found = new Map();
      const add = (lead) => {
        if (!lead.key) return;
        const prev = found.get(lead.key);
        if (prev) { prev.sources = [...new Set([...prev.sources, lead.source])]; for (const k of ['audience', 'family', 'age', 'note', 'listUrl', 'priceGuess', 'category']) if (prev[k] == null || prev[k] === '') prev[k] = lead[k]; return; }
        found.set(lead.key, { ...lead, sources: [lead.source] });
      };
      for (const x of pasted) add(x);
      if (sources.includes('pool')) for (const x of LEAD_POOL) if (cats.includes(x.category)) add(x);
      // 1b. 三路 AI 联网搜索（Tavily / Exa 找同类 / Perplexity & 豆包联网 & 博查），清洗去重后汇入候选池
      const aiEngines = ['tavily', 'exa', 'online_llm'].filter((e) => sources.includes(e));
      let aiSearchStats = null;
      if (aiEngines.length) {
        if (!aiSearch) {
          ctx.log('未初始化 AI 搜索模块，跳过联网搜索', 'WARN');
        } else {
          const allBrands = repo.listBrands();
          const allLeads = repo.listLeads();
          const exNames = [...new Set([...allBrands.map((b) => b.name), ...allLeads.filter((l) => l.status === 'ignored' || l.status === 'added').map((l) => l.name)])];
          const exKeys = [...new Set([...allBrands.map((b) => domainOf(b.url)?.key).filter(Boolean), ...allLeads.filter((l) => l.status === 'ignored' || l.status === 'added').map((l) => l.key).filter(Boolean)])];
          for (const cat of cats) {
            ctx.checkCancel();
            ctx.log(`启动 AI 联网搜索（${aiEngines.join(' + ')} · ${categoryOf(cat).label}${p.query ? ` · 词「${p.query}」` : ''}）`);
            const res = await aiSearch.discoverBrands({
              engines: aiEngines,
              category: cat,
              threshold: tFor(cat),
              ageMin: p.ageMin,
              ageMax: p.ageMax,
              count: Number(p.count) || 25,
              query: p.query || '',
              seedInput: p.seedBrands || '',
              libraryBrands: allBrands,
              excludeNames: exNames,
              excludeKeys: exKeys,
              llm,
              log: (msg, level) => ctx.log(msg, level),
              signal: ctx.signal,
            });
            aiSearchStats = res.stats;
            for (const x of res.leads || []) add({ ...x, category: cat });
          }
        }
      }
      if (sources.includes('model') || nameOnly.length) {
        if (!llm.configured) ctx.log(`没有配置文字模型（.env 的 LLM_MODEL），${sources.includes('model') ? '跳过大模型推荐' : ''}${nameOnly.length ? `${sources.includes('model') ? '；' : ''}只有名字没有官网的 ${nameOnly.length} 个没法补官网：${nameOnly.map((x) => x.name).join('、')}` : ''}`, 'WARN');
        else {
          const exclude = [...new Set([...repo.listBrands().map((b) => b.name), ...repo.listLeads().map((l) => l.name), ...[...found.values()].map((x) => x.name)])];
          const total = sources.includes('model') ? Math.max(5, Math.min(60, Number(p.count) || 30)) : 0;
          // 全部品类时每个品类问一次（数量平分，至少 5 个）；只有名字的品牌在第一次一起补官网
          const asks = total ? cats.map((cat) => ({ cat, count: cats.length > 1 ? Math.max(5, Math.round(total / cats.length)) : total })) : [{ cat: pasteCat, count: 0 }];
          const pastedNames = new Set(nameOnly.map((x) => x.name.toLowerCase()));
          for (const [i, ask] of asks.entries()) {
            ctx.checkCancel();
            const names = i === 0 ? nameOnly.map((x) => x.name) : [];
            if (!ask.count && !names.length) continue;
            ctx.log(`请大模型${ask.count ? `推荐 ${ask.count} 个「${categoryOf(ask.cat).label}」品牌（美国 ${p.ageMin}–${p.ageMax} 岁女性、中位价 ≥ $${tFor(ask.cat)}）` : ''}${names.length ? `${ask.count ? '，并' : ''}补 ${names.length} 个品牌的官网` : ''}`);
            try {
              const reply = await llm.chat(leadPrompt({ ageMin: p.ageMin, ageMax: p.ageMax, threshold: tFor(ask.cat), count: ask.count, exclude, names, category: ask.cat }), { json: true, maxTokens: 6000, temperature: 0.4, signal: ctx.signal });
              const leads = parseModelLeads(reply.json, { category: ask.cat });
              for (const x of leads) { add({ ...x, source: pastedNames.has(x.name.toLowerCase()) ? 'paste' : 'model' }); exclude.push(x.name); }
              ctx.log(`大模型${reply.model ? `（${reply.model}）` : ''}给了 ${leads.length} 个品牌（官网都要实测，编错的会显示“官网打不开”）`);
            } catch (error) {
              if (ctx.signal?.aborted) throw error;
              ctx.log(`大模型推荐没成：${error.message}`, 'WARN');
            }
          }
        }
      }
      // 2. 去掉品牌库里已有的、忽略过的、最近核过的
      const recheckMs = (Number(p.recheckDays) || 14) * 86_400_000;
      const todo = [];
      let inLib = 0;
      let fresh = 0;
      let ignored = 0;
      for (const lead of found.values()) {
        if (lib.has(lead)) { inLib += 1; continue; }
        const info = { category: lead.category || 'dresses', audience: lead.audience || '', family: lead.family || '', age: lead.age || null, note: lead.note || '', listUrl: lead.listUrl || '', priceGuess: lead.priceGuess ?? null, sources: lead.sources };
        const old = repo.getLeadByKey(lead.key);
        if (old?.status === 'ignored') { ignored += 1; continue; }
        if (old?.status === 'added') { inLib += 1; continue; }
        // 描述类信息不覆盖已有的（人工看过的候选池说明优先）
        const keep = old ? Object.fromEntries(Object.entries(info).filter(([k, v]) => k === 'sources' ? true : (old.info[k] == null || old.info[k] === '') && v != null && v !== '')) : info;
        if (old) keep.sources = [...new Set([...(old.info.sources || []), ...lead.sources])];
        const saved = repo.upsertLead({ key: lead.key, name: lead.name, url: domainOf(lead.domain)?.url || old?.url, source: lead.sources[0], info: keep });
        if (!p.recheck && saved.checkedAt && Date.now() - Date.parse(saved.checkedAt) < recheckMs) { fresh += 1; continue; }
        todo.push(saved);
      }
      ctx.log(`候选 ${found.size} 个：品牌库里已有 ${inLib}，忽略过的 ${ignored}，${Math.round(recheckMs / 86_400_000)} 天内核过的 ${fresh}${p.recheck ? '' : '（勾“重新核”会再核一遍）'}；这次实测 ${todo.length} 个`);
      // 3. 实测官网 + 网站热度
      const sitesPool = Array.from({ length: 4 }, () => deps.brandSites || createBrandSites({ retries: 1, timeoutMs: 25_000 }));
      const browser = { on: p.browser !== false };
      let n = 0;
      const tally = {};
      await mapPool(todo, 4, async (lead, i) => {
        ctx.checkCancel();
        let info;
        try {
          info = await checkLead(ctx, lead, { sitesImpl: sitesPool[i % sitesPool.length], browser });
        } catch (error) {
          if (ctx.signal?.aborted) throw error;
          info = { checkedAt: new Date().toISOString(), checkNote: `核的时候出错：${error.message.slice(0, 160)}` };
        }
        const r = await siteRank.rank(lead.key, { signal: ctx.signal }).catch(() => null);
        if (r) Object.assign(info, { rank: r.rank, rank30: r.rank30, rankDate: r.date });
        const saved = repo.upsertLead({ key: lead.key, info, checkedAt: info.checkedAt });
        const j = judgeLead(saved.info, { threshold: tFor(saved.info.category), minDresses: p.minDresses });
        tally[j.verdict] = (tally[j.verdict] || 0) + 1;
        n += 1;
        const cat = categoryOf(saved.info.category);
        ctx.log(`${lead.name}（${cat.label}）：${VERDICTS[j.verdict]}${info.count ? `；${cat.unit === '款' ? '' : cat.unit}${info.count} 款，正价中位 ${info.currency && info.currency !== 'USD' ? `${info.currency} ${info.median}（约 $${j.medianUsd}）` : `$${info.median}`}` : ''}${info.rank ? `；网站排名 ${info.rank}` : ''}${info.checkNote ? `；${info.checkNote}` : ''}`, j.verdict === 'dead' ? 'WARN' : 'INFO');
        ctx.progress(n, todo.length, lead.name);
      }, { signal: ctx.signal });
      const parts = ['pass', 'fx', 'check', 'low', 'few', 'dead'].filter((k) => tally[k]).map((k) => `${VERDICTS[k]} ${tally[k]}`);
      const summary = `实测 ${todo.length} 个候选${parts.length ? `：${parts.join('，')}` : ''}（${cats.length > 1 ? '各品类按各自门槛' : `门槛 $${tFor(cats[0])}`}）${inLib ? `；品牌库已有 ${inLib} 个没重复核` : ''}`;
      if (p.scheduled && ((tally.pass || 0) + (tally.fx || 0)) > 0) {
        notify(`定时 AI 找品牌完成：新发现 ${(tally.pass || 0) + (tally.fx || 0)} 家达标独立站（${summary}），请到「步骤 1 品牌库 → 找新品牌」确认加入。`);
      }
      return { summary, tally, aiSearch: aiSearchStats };
    },
  });

  // ---------- 步骤 2 Echotik ----------
  // 实验：借页面自己的请求头逐页调私有接口 /api/v1/data/products。没在真机上验证过，翻页过快会被 10008 限频；
  // 推荐做法是在 Echotik 商品库官方导出 1000 条后导入（/api/projects/:id/products/import），再用 echotik.detail 采详情。
  runner.register('echotik.collect', {
    title: 'Echotik 商品榜采集（页面翻页 · 监听响应）', lane: 'browser',
    async run(ctx) {
      const p = { dateRange: 90, perPage: 50, maxPages: 20, chunk: 4, ...ctx.params };
      let page = ctx.result.nextPage || 1;
      let collected = ctx.result.collected || 0;
      let pagesSinceRest = 0;
      let lastPageError = '';
      const ids = new Set(ctx.result.ids || []);
      const endPage = Number(p.maxPages);
      ctx.progress(page - 1, endPage, `从第 ${page} 页开始`);
      while (page <= endPage) {
        ctx.checkCancel();
        let out;
        try {
          out = await ego.echotikRanking({ taskSpace: spaceFor(ctx.job), background: true, allowClaim: Boolean(ctx.params.allowEgoClaim), startPage: page, pages: Math.min(p.chunk, endPage - page + 1), paceMs: config.echotik.paceMs, listPath: p.listPath || '/products', query: { dateRange: p.dateRange, perPage: p.perPage, order: p.order, categoryId: p.categoryId, categoryIds: p.categoryIds, categoryParam: p.categoryParam, keyword: p.keyword, extra: p.extra } });
        } catch (error) { ctx.setResult({ nextPage: page, collected, ids: [...ids] }); rethrowBrowser(error); }
        if (out.fallback === 'dom') {
          ctx.log(`没拿到接口请求头，读了页面表格 ${out.table.rows.length} 行（只有当前页）。请跑 echotik 探针核对页面。`, 'WARN');
          for (const row of out.table.rows) if (row.pid) { repo.upsertProduct({ id: row.pid, title: row.cells.join(' ').slice(0, 200), cover_url: row.cover, url: `${config.echotik.base}/products/${row.pid}`, source: 'echotik-dom' }); ids.add(row.pid); }
          if (ctx.params.workflow12) throw new JobBlocked('Echotik 榜单没拿到接口请求头，只读到当前页表格；请确认已登录并核对页面后再继续', 'ECHOTIK_HEADERS_NOT_CAPTURED');
          break;
        }
        const pages = out.pages || [];
        let rowsThisCall = 0;
        for (const pg of pages) {
          if (pg.error) { lastPageError = `第 ${pg.page} 页：${pg.error}`; ctx.log(`${lastPageError}`, 'WARN'); continue; }
          for (const row of pg.rows || []) {
            const product = normalizeProduct(row, { source: `echotik-ranking:${p.dateRange}d`, dateRangeDays: Number(p.dateRange) });
            if (!product) continue;
            product.raw = { rank_page: pg.page, sales_nd: row.sales_nd, dateRange: p.dateRange, shipping: row.shipping_price, seller_type: row.seller_type };
            product.shop_id = row.shop_id || product.shop_id;
            product.seller_type = row.seller_type || '';
            repo.upsertProduct(product);
            ids.add(product.id);
            rowsThisCall += 1;
          }
          ctx.log(`第 ${pg.page} 页：${(pg.rows || []).length} 款（HTTP ${pg.status}，code ${pg.code}${pg.msg ? `，${pg.msg}` : ''}）`);
        }
        collected += rowsThisCall;
        const lastDone = pages.filter((x) => !x.error).at(-1)?.page || page - 1;
        page = lastDone + 1;
        ctx.setResult({ nextPage: page, collected, ids: [...ids] });
        ctx.progress(page - 1, endPage, `已采 ${collected} 款`);
        if (!rowsThisCall || out.lastPage || pages.some((x) => x.error || !(x.rows || []).length)) { ctx.log('没有更多数据或遇到错误，停止翻页'); break; }
        pagesSinceRest += pages.length;
        if (pagesSinceRest >= config.echotik.pagesPerRest) { const rest = config.echotik.restMs * (0.8 + Math.random() * 0.4); ctx.log(`连续查了 ${pagesSinceRest} 页，休息 ${Math.round(rest / 1000)} 秒`); await ctx.sleep(rest); pagesSinceRest = 0; }
      }
      if (ctx.job.projectId) repo.addProjectCandidates(ctx.job.projectId, [...ids]);
      if (ctx.params.workflow12 && !ids.size) throw new JobBlocked(`Echotik 榜单没采到商品${lastPageError ? `（${lastPageError}）` : '（检查登录状态、类目 ID 和接口返回）'}`, 'ECHOTIK_EMPTY_RANKING');
      // 封面图存到主机（Echotik 的封面链接带到期时间）；一键流程里由下一步统一验收，不另外排队
      if (!ctx.params.workflow12 && ctx.job.projectId && [...ids].some((id) => { const x = repo.getProduct(id); return x && !x.cover_file && isRemote(x.cover_url); })) runner.enqueue('products.covers', { projectId: ctx.job.projectId, params: { ids: [...ids] }, createdBy: ctx.job.createdBy });
      return { summary: `采集 ${ids.size} 款（近 ${p.dateRange} 天榜）`, collected: ids.size };
    },
  });

  // 详情页 UI 采集（工具包 echotik_ui_collect.mjs 的页面逻辑）：每批一个 ego-browser 进程，每采完一款当场落库。
  // 只有任务开始/人点「继续」后的第一批可以收回窗口；后面的批次发现人在用就停下等人，不抢。
  runner.register('echotik.detail', {
    title: 'Echotik 详情页采集（区间概览 · 每日销量 · 低星评论）', lane: 'browser',
    async run(ctx) {
      const p = ctx.params;
      const d = config.echotik.detail;
      const range = validateRange(p.start, p.end, { maxDays: d.maxDays });
      const days = rangeDays(range.start, range.end);
      const ids = [...new Set((p.ids || []).map(String))];
      if (!ids.length) throw new Error('没有要采的商品');
      const batchSize = Math.max(1, Math.min(50, Number(p.batch) || d.batch));
      const ranks = new Map();
      if (ctx.job.projectId) for (const row of repo.listProjectProducts(ctx.job.projectId, { included: null, limit: 100000 })) ranks.set(row.id, row.listRank ?? row.rank ?? null);
      ids.forEach((id, i) => { if (ranks.get(id) == null) ranks.set(id, i + 1); });

      // 停止标记：取消任务时写，脚本在两款之间看到就停（工具包的 echotik.stop）；开始/继续时清掉旧的
      const stopPath = join(paths.data, 'echotik-detail', `${ctx.job.id}.stop`);
      mkdirSync(dirname(stopPath), { recursive: true });
      rmSync(stopPath, { force: true });
      const onAbort = () => { try { writeFileSync(stopPath, new Date().toISOString()); } catch { /* 目录没了也只是少一次提前停 */ } };
      ctx.signal.addEventListener('abort', onAbort, { once: true });

      // 本次任务里已经处理过的不再重试（部分完成的留给下一次任务，和工具包每次 collect 一样）；三项都 complete 的跳过
      const done = new Set(ctx.result.done || []);
      const state = repo.detailState(ids, range);
      const pending = ids.filter((id) => !done.has(id) && (state.get(id)?.complete.length || 0) < 3);
      const queue = [...pending.filter((id) => !state.get(id)?.touched), ...pending.filter((id) => state.get(id)?.touched)];
      let progressed = ids.length - queue.length;
      ctx.log(`${range.start} 至 ${range.end}（${days.length} 天）：共 ${ids.length} 款，已齐或本次已处理 ${progressed} 款，待采 ${queue.length} 款，每批 ${batchSize} 款`);
      ctx.progress(progressed, ids.length, `待采 ${queue.length} 款`);
      const STATUS = { complete: '齐', partial: '待补', not_collected: '未采', blocked_auth: '被登录/验证挡住' };
      const saveItem = (item) => {
        const r = repo.saveDetailItem(item, { start: range.start, end: range.end, days });
        const issues = Object.entries(item.issues || {}).map(([k, v]) => `${k}: ${String(v).replace(/^Error:\s*/, '').slice(0, 120)}`);
        ctx.log(`#${ranks.get(r.id) ?? '-'} ${r.id}：概览${STATUS[r.statuses.detail_overview] || '-'}，每日销量${STATUS[r.statuses.daily_sales] || '-'}（${r.dailyDays ?? '-'}/${days.length} 天${r.dailySum != null ? `，合计 ${r.dailySum}` : ''}），评论${STATUS[r.statuses.reviews] || '-'}（${r.reviewRows ?? '-'} 条${item.reviews?.sortEvidence ? `，${item.reviews.sortEvidence}` : ''}）${issues.length ? `；${issues.join('；')}` : ''}${item.elapsedMs ? `，${Math.round(item.elapsedMs / 1000)} 秒` : ''}`, issues.length || item.blocked ? 'WARN' : 'INFO');
        if (!item.blocked) { done.add(r.id); progressed += 1; }
        ctx.setResult({ done: [...done], range: { start: range.start, end: range.end } });
        ctx.progress(progressed, ids.length, `已处理 ${progressed}/${ids.length} 款`);
      };
      const space = p.spaceId != null && String(p.spaceId).trim() !== '' ? { spaceId: Number(p.spaceId) } : { taskSpace: spaceFor(ctx.job) };
      let consecutiveFailures = 0;
      try {
        for (let b = 0; b * batchSize < queue.length; b += 1) {
          ctx.checkCancel();
          const slice = queue.slice(b * batchSize, (b + 1) * batchSize);
          const fresh = repo.detailState(slice, range);
          const targets = slice.map((id) => ({ id, url: `${config.echotik.base}/products/${id}`, rank: ranks.get(id), complete: fresh.get(id)?.complete || [], reviewCount: fresh.get(id)?.reviewCount ?? null, touched: Boolean(fresh.get(id)?.touched) }))
            .filter((t) => t.complete.length < 3);
          const finalBatch = (b + 1) * batchSize >= queue.length;
          if (!targets.length) continue;
          let out;
          try {
            out = await ego.echotikDetail({ ...space, start: range.start, end: range.end, targets, stopPath, allowClaim: b === 0, finalBatch, consecutiveFailures, maxDays: d.maxDays }, {
              itemTimeoutMs: d.itemTimeoutMs,
              onItem: saveItem,
              onLog: (event) => { if (event?.status) ctx.log(`Ego：${event.status}${event.issue ? ` ${String(event.issue).slice(0, 300)}` : ''}`, event.status === 'stopped' ? 'WARN' : 'INFO'); },
            });
          } catch (error) {
            ctx.checkCancel();
            rethrowBrowser(error);
          }
          consecutiveFailures = Number(out?.consecutiveFailures) || 0;
          if (out?.stopped) { ctx.checkCancel(); ctx.log('看到停止标记，停在这一批'); break; }
          if (!finalBatch) {
            const rest = d.restMs * (0.8 + Math.random() * 0.4);
            if (rest > 0) { ctx.log(`这一批 ${targets.length} 款采完，休息 ${Math.round(rest / 1000)} 秒`); await ctx.sleep(rest); }
          }
        }
      } finally {
        ctx.signal.removeEventListener('abort', onAbort);
        rmSync(stopPath, { force: true });
      }
      const cov = repo.detailCoverage(ids, range);
      let full = 0;
      let partial = 0;
      for (const id of ids) {
        const statuses = DETAIL_DATASETS.map((k) => cov.get(id)?.[k]?.status || 'not_collected');
        if (statuses.every((s) => s === 'complete')) full += 1;
        else if (statuses.some((s) => s !== 'not_collected')) partial += 1;
      }
      return { summary: `${range.start} 至 ${range.end}：${full} 款三项齐全，${partial} 款待补，${ids.length - full - partial} 款未采`, full, partial, notCollected: ids.length - full - partial, range: { start: range.start, end: range.end } };
    },
  });

  runner.register('products.filter', {
    title: 'top1000 与动销筛选', lane: 'local',
    async run(ctx) {
      const project = repo.getProject(ctx.job.projectId);
      if (!project) throw new Error('项目不存在');
      const params = { window: 90, topN: 1000, minSales: 1, minSales30d: 1, ...project.params.filter, ...ctx.params.filter };
      const products = repo.projectCandidates(project.id).map((c) => { const p = repo.getProduct(c.id); return p && { ...p, listRank: c.listRank }; }).filter(Boolean);
      const { kept, dropped, order } = rankAndFilter(products, params);
      repo.setProjectProducts(project.id, kept, dropped);
      if (order === 'list') ctx.log(`按官方导出表的顺序排（${kept.filter((k) => k.listRank != null).length} 款带导出顺序）；导出表里没有近 ${params.window} 天销量的不因此筛掉`);
      const fallback = kept.filter((k) => k.fallback).length;
      if (fallback) ctx.log(`${fallback} 款没有近 ${params.window} 天销量，按近 30 天排序（Echotik 导出表只有 30 天/累计口径）`, 'WARN');
      repo.setStepState(project.id, 'echotik', { filter: params, kept: kept.length, dropped: dropped.length });
      if (ctx.params.workflow12 && !kept.length) throw new Error(`筛选后没有符合条件的商品：候选 ${products.length} 款，筛掉 ${dropped.length} 款（保留淘汰原因，不放宽规则）`);
      return { summary: `候选 ${products.length} 款 → 保留 top ${kept.length}，筛掉 ${dropped.length}`, kept: kept.length, dropped: dropped.length };
    },
  });

  runner.register('products.covers', {
    title: '封面图存到主机', lane: 'local',
    async run(ctx) {
      // 默认：项目里导入过的全部商品（含被筛掉的，改 top 以后还要用）；导入时只传这次导入的 ids
      const ids = ctx.params.ids?.length ? ctx.params.ids : repo.projectCandidates(ctx.job.projectId).map((c) => c.id);
      const items = ids.map((id) => repo.getProduct(id)).filter(Boolean);
      const had = items.filter(hasCover).length;
      const todo = items.filter((p) => isRemote(p.cover_url) && (ctx.params.force || !hasCover(p)));
      const noLink = items.filter((p) => !hasCover(p) && !isRemote(p.cover_url)).length;
      ctx.log(`${items.length} 款：已经存过 ${had} 张，这次下载 ${todo.length} 张${noLink ? `，${noLink} 款没有封面链接` : ''}`);
      let saved = 0, failed = 0, expired = 0, bytes = 0, done = 0;
      const failedItems = [];
      await mapPool(todo, 6, async (p) => {
        // 先 await 再累加：写成 bytes += await … 时几路并发会互相覆盖
        try { const n = await saveCover(p); bytes += n; saved += 1; } catch (error) {
          failed += 1;
          failedItems.push(p);
          if (/HTTP 40[34]/.test(error.message)) expired += 1;
          if (failed <= 5) ctx.log(`${p.id} 封面没存下来：${error.message}`, 'WARN');
        }
        done += 1;
        if (done % 50 === 0 || done === todo.length) ctx.progress(done, todo.length, `已存 ${saved} 张`);
      }, { signal: ctx.signal });
      // 对首轮超时/偶发失败的封面自动重试 2 轮（降并发到 3），避免轻微网络抖动就停下来等人工点继续
      let retryQueue = failedItems;
      for (let round = 1; round <= 2 && retryQueue.length; round++) {
        ctx.checkCancel();
        ctx.log(`自动重试第 ${round} 轮：补下载 ${retryQueue.length} 张失败封面`);
        await new Promise((r) => setTimeout(r, round * 2000));
        const nextFailed = [];
        await mapPool(retryQueue, 3, async (p) => {
          try { const n = await saveCover(p); bytes += n; saved += 1; failed = Math.max(0, failed - 1); } catch { nextFailed.push(p); }
        }, { signal: ctx.signal });
        retryQueue = nextFailed;
      }
      if (retryQueue.length) ctx.log(`自动重试 2 轮后仍有 ${retryQueue.length} 张封面未存下来`, 'WARN');
      const hint = expired ? 'Echotik 导出表里的封面链接导出后约 24 小时内有效，多半是过期了：用同样的条件重新导出一次再导入，会自动补存' : '';
      if (hint) ctx.log(hint, 'WARN');
      if (ctx.params.workflow12) {
        const left = repo.listProjectProducts(ctx.job.projectId).filter((p) => isRemote(p.cover_url) && !hasCover(p));
        const totalNeed = Math.max(1, repo.listProjectProducts(ctx.job.projectId).length);
        // 超过 5% 或超过 30 张才阻塞等人工；极个别死链记警告并放行，不卡死全自动流程
        const hardLimit = Math.max(3, Math.min(30, Math.ceil(totalNeed * 0.05)));
        if (left.length > hardLimit || (expired > 0 && left.length > 0)) {
          throw new JobBlocked(`主图还没存齐：${left.length} 款封面没保存到主机${expired ? `（${expired} 张链接过期）` : ''}${hint ? `。${hint}` : ''}`);
        }
        if (left.length) ctx.log(`${left.length} 张偶发死链封面跳过，继续下一步打标`, 'WARN');
      } else if (todo.length && !saved) throw new Error(`${failed} 张封面都没存下来${hint ? `。${hint}` : ''}`);
      return { summary: `存好 ${saved} 张（${(bytes / 1024 / 1024).toFixed(1)}MB）${had ? `，之前已存 ${had} 张` : ''}${failed ? `，${failed} 张没存下来` : ''}`, saved, had, failed, expired };
    },
  });

  runner.register('products.tag', {
    title: 'TK 商品打标', lane: 'llm',
    async run(ctx) {
      // 按项目排名（导出顺序 / 销量）排队：先看最可能进漏斗的款，时间不够时也不浪费
      const items = repo.listProjectProducts(ctx.job.projectId);
      const tx = projectTaxonomy(repo.getProject(ctx.job.projectId));
      const r = await tagItems(ctx, items, {
        label: 'TK 商品', getTaxonomy: () => tx, limitVision: Number(ctx.params.limit ?? 300), minutes: Number(ctx.params.minutes || 0), force: Boolean(ctx.params.force),
        getImage: (p) => coverRef(p) || p.images?.[0], getImages: (p) => [coverRef(p), ...(p.images || []).filter((u) => u !== p.cover_url)].filter((u, i, a) => u && a.indexOf(u) === i),
        getTitle: (p) => p.title, getDescription: (p) => p.description || '', getTags: (p) => p.tags,
        saveTags: (p, tags, source) => repo.setProductTags(p.id, tags, source),
      });
      if (ctx.params.workflow12) {
        const c = repo.countProjectProducts(ctx.job.projectId);
        const failLimit = Math.max(3, Math.min(30, Math.ceil(Math.max(1, c.kept) * 0.05)));
        if (r.remaining > 0 || (r.visionFailed || 0) > failLimit || c.tagged < c.kept) {
          throw new JobBlocked(`商品打标还没完成：待看图 ${Math.max(r.remaining || 0, c.kept - c.tagged)} 款，看图失败 ${r.visionFailed || 0} 款`);
        }
        if (r.visionFailed > 0) ctx.log(`${r.visionFailed} 款看图失败（占比 ≤5%，已保留文字打标），自动放行进入第 3 步`, 'WARN');
      }
      return { summary: `关键词 ${r.textOnly} 款，看图 ${r.vision} 款${r.cached ? `（缓存 ${r.cached}）` : ''}${r.rechecked ? `，复核 ${r.rechecked}` : ''}${r.remaining ? `，还有 ${r.remaining} 款待看图` : ''}`, ...r };
    },
  });

  // ---------- 步骤 3 格子 ----------
  /** 归格（人工改过的维度保留）。返回带新 grid 的商品。 */
  function regrid(items) {
    return items.map((p) => {
      const manual = p.grid?.manual;
      const auto = assignGrid(p);
      const grid = manual ? { ...auto, ...manual, manual, cell: `${manual.crowd || auto.crowd}|${manual.scene || auto.scene}` } : auto;
      repo.setProductGrid(p.id, grid);
      return { ...p, grid };
    });
  }

  runner.register('grid.assign', {
    title: '人群 × 场景归格', lane: 'local',
    async run(ctx) {
      const items = regrid(repo.listProjectProducts(ctx.job.projectId));
      updateOpportunities(ctx.job.projectId);
      return { summary: `归格 ${items.length} 款` };
    },
  });

  // ---------- 步骤 3–4 矩阵版筛选（规则 v1.2：硬门 → 落格 → 语言 → 聚合 → 判格 → 格内择优 → 配额，再接验证前几轮） ----------
  const matrixSummaryLine = (s) => `${s.total} 款 → 清洁后 ${s.cleaned}（剔 ${s.dropped}）→ 过硬门 ${s.pool}（砍 ${s.gateCut}：价格 ${s.doorCut.price} / 品类 ${s.doorCut.category} / 贴身 ${s.doorCut.fit} / 尺码 ${s.doorCut.size}）→ 落进 264 格 ${s.placed}（风格未看图 ${s.unjudged}）→ 带语言 ${s.lang} → 机会格 ${s.opportunities}（观察格 ${s.watch}）→ 格内入选 ${s.picked} → 名单 ${s.candidates}（正式 ${s.formal} / 探索 ${s.explore}${s.fallbackCandidates ? ` / 兜底验证 ${s.fallbackCandidates}` : ''}）`;
  runner.register('matrix.build', {
    title: '矩阵：硬门 → 落格 → 语言 → 判格 → 格内择优 → 配额', lane: 'local',
    async run(ctx) {
      const projectId = ctx.job.projectId;
      const project = repo.getProject(projectId);
      if (!project) throw new Error('项目不存在');
      const listed = repo.listProjectProducts(projectId);
      if (!listed.length) throw new Error('项目里还没有商品（步骤 2）');
      const tx = projectTaxonomy(project);
      const coreAxes = funnelCoreOf(tx);
      // 先按最新的标签重新归格；主机上存了封面的算一下图片指纹（清洁去重用）
      const items = regrid(listed).map((p) => {
        const file = p.cover_file ? safeJoin(paths.data, p.cover_file) : null;
        return file && existsSync(file) ? { ...p, coverHash: createHash('sha1').update(readFileSync(file)).digest('hex') } : p;
      });
      ctx.progress(1, 4, '已归格');
      // 品牌对照范围严格只取项目勾选的品牌（没勾品牌时不回退全库，防止跨品类串品牌）
      const allBrands = repo.listBrands();
      const projectBrandIds = new Set(project.brandIds || []);
      const brands = projectBrandIds.size ? allBrands.filter((b) => projectBrandIds.has(b.id)) : [];
      const withLang = brands.filter((b) => b.language?.affinity && b.status !== 'excluded');
      const brandProducts = Object.fromEntries(withLang.map((b) => [b.id, repo.listBrandProducts(b.id)]));
      const styleOf = (bp) => (seenImage(bp.tags || {}) ? styleFor(bp.tags, bp.title).code : null);
      const params = matrixParams(project);
      const m = buildMatrix({ products: items, brands, brandProducts, params, coreAxes, styleOf });
      ctx.progress(2, 4, '已建表');
      // 语言对照结果也写进 matches（商品页的匹配列、打样名单的产品档案按品牌读它）
      const byBrand = new Map();
      for (const x of m.matches) { if (!byBrand.has(x.brandId)) byBrand.set(x.brandId, []); byBrand.get(x.brandId).push(x); }
      for (const [brandId, rows] of byBrand) repo.saveMatches(projectId, brandId, rows);
      // 名单（和人工放行的）走当季 / 平替 / 需求 / 能拍 / 分档 / 供应链
      const manualMap = repo.manualFor(projectId, MATRIX_BRAND);
      const brandById = new Map(brands.map((b) => [b.id, b]));
      const cellTop = new Map();
      for (const [cell, per] of Object.entries(m.t9.cells)) {
        const best = Object.entries(per).sort((a, b) => (a[1].layer === b[1].layer ? b[1].n - a[1].n : a[1].layer === 'lang' ? -1 : 1))[0];
        if (best) cellTop.set(cell, best[0]);
      }
      const byId = new Map(items.map((p) => [p.id, p]));
      const all = [...m.rows, ...m.dropped.map((d) => ({ id: d.id, status: 'dropped', reason: d.reason, kind: d.kind, mainId: d.mainId || '' }))];
      const results = [];
      for (const row of all) {
        const p = byId.get(row.id);
        if (!p) continue;
        const manual = manualMap[row.id] || {};
        // 参照品牌：语言层命中 → 款式层命中 → 这一格 T9 里款最多的品牌（平替轮用“该格的品牌代表款”）
        row.refBrandId = row.lang?.best?.brandId || row.styleRef?.best?.brandId || cellTop.get(row.cell3) || '';
        let res;
        if (row.status === 'candidate' || manual.candidate?.result === 'pass') {
          const brand = brandById.get(row.refBrandId) || {};
          const match = brand.language ? scoreProduct(p.tags, brand.language) : {};
          res = evaluateProduct({ product: p, tags: p.tags, grid: p.grid, match, brand: { name: brand.name, medianPrice: brand.medianPrice }, manual, monthly: p.monthly, reviews: p.reviewStats, coreAxes, matrix: row }, project.params.funnel || {});
        } else {
          const result = ['quota', 'reserve'].includes(row.status) ? 'pool' : 'fail';
          res = { rounds: [{ key: 'candidate', no: 1, name: MATRIX_ROUNDS[0].name, result, reason: row.reason || row.status }], reached: 1, destination: result === 'pool' ? '观察池' : '出局', reason: row.reason || row.status, grade: '' };
        }
        row.destination = res.destination;
        repo.saveFunnel(projectId, MATRIX_BRAND, row.id, res, manual);
        results.push(res);
      }
      repo.pruneFunnel(projectId, MATRIX_BRAND, all.map((r) => r.id));
      const summary = funnelSummary(results, MATRIX_ROUNDS);
      const data = {
        summary: m.summary, ledger: m.ledger, dupGroups: m.dupGroups, gates: m.gates, params: m.params,
        layers: { lang: m.layers.lang.map((b) => ({ id: b.id, name: b.name, medianPrice: b.medianPrice })), style: m.layers.style.map((b) => ({ id: b.id, name: b.name, medianPrice: b.medianPrice })), noProfile: m.layers.noProfile.map((b) => ({ id: b.id, name: b.name, medianPrice: b.medianPrice })) },
        cells: m.cells, proj: m.proj, styleScene: m.styleScene, t9: m.t9, judge: m.judge, quota: m.quota,
        funnel: summary, fallback: m.fallback,
      };
      repo.saveMatrix(projectId, { rows: all, data, version: m.version });
      repo.setStepState(projectId, 'matrix', { version: m.version, builtAt: new Date().toISOString(), summary: m.summary, destinations: summary.destinations, warnings: Object.values(m.gates).flat().filter((g) => !g.ok).map((g) => `${g.name}：${g.detail}`) });
      ctx.progress(4, 4, '完成');
      ctx.log(matrixSummaryLine(m.summary));
      if (m.fallback.active) ctx.log(`原规则零候选：兜底验证 ${m.fallback.selected}/${m.fallback.limit} 款；C4/C5未改判，继续第4步检查`, 'WARN');
      if (m.summary.directions.length) ctx.log(`名单方向：${m.summary.directions.join('、')}；持久款 ${m.summary.candidateLanes.durable}、冲量新品 ${m.summary.candidateLanes.momentum}${m.summary.candidateLanes.unknown ? `、上架时间缺失 ${m.summary.candidateLanes.unknown}` : ''}`);
      if (m.summary.gmvBasis.includes('7d')) ctx.log('成交额按 Echotik 导出的近 7 天 × 30/7 折成近 30 天；导出时间如果碰上大促（黑五、网一），会偏高', 'WARN');
      for (const g of Object.values(m.gates).flat().filter((x) => !x.ok)) ctx.log(`${g.name}没过（${g.rule}）：${g.detail}`, 'WARN');
      const picks = (summary.destinations['稳妥款'] || 0) + (summary.destinations['可做款'] || 0) + (summary.destinations['待供应链审查'] || 0);
      notify(`「${project.name}」矩阵建好：机会格 ${m.summary.opportunities} 个，名单 ${m.summary.candidates} 款（正式 ${m.summary.formal} / 探索 ${m.summary.explore} / 兜底验证 ${m.summary.fallbackCandidates}），验证前筛选后 ${picks} 款待人工复核`);
      return { summary: `${matrixSummaryLine(m.summary)}；验证前筛选后稳妥/可做/待审 ${picks} 款`, version: m.version, destinations: summary.destinations, eligible: all.filter(r=>['稳妥款','可做款','待供应链审查'].includes(r.destination)).map(r=>r.id) };
    },
  });

  function updateOpportunities(projectId) {
    const project = repo.getProject(projectId);
    const items = repo.listProjectProducts(projectId);
    const matches = repo.listMatches(projectId);
    const langBy = new Map();
    for (const m of matches) if (m.tier === TIER.A || m.tier === TIER.B) langBy.set(m.productId, true);
    // 旧算法（2D 格 + 每个品牌的 8 轮漏斗）留作对照：潜力款只看旧漏斗的结论
    const potential = new Set(repo.listFunnel(projectId).filter((f) => f.brandId !== MATRIX_BRAND && ['稳妥款', '可做款', '待供应链审查', '保留'].includes(f.destination)).map((f) => f.productId));
    const rows = items.filter((p) => p.grid?.cell).map((p) => ({ productId: p.id, cell: p.grid.cell, styleCell: `${p.grid.style}|${p.grid.scene}`, gmv: p.gmv_30d, hasLanguage: langBy.has(p.id), potential: potential.has(p.id) }));
    const opportunities = opportunityCells(rows);
    const styleCells = opportunityCells(rows, { cellKey: 'styleCell' });
    repo.setStepState(projectId, 'grid', { opportunities, styleCells, matched: matches.length > 0 });
    return { opportunities, project };
  }

  // ---------- 步骤 4 漏斗 ----------
  runner.register('funnel.run', {
    title: '品牌语言比对 + 8 轮漏斗', lane: 'local',
    async run(ctx) {
      const project = repo.getProject(ctx.job.projectId);
      if (!project) throw new Error('项目不存在');
      const brandIds = ctx.params.brandIds?.length ? ctx.params.brandIds : project.brandIds;
      if (!brandIds.length) throw new Error('项目还没有选目标品牌（步骤 1）');
      const items = repo.listProjectProducts(project.id);
      if (!items.length) throw new Error('项目里还没有商品（步骤 2）');
      const coreAxes = funnelCoreOf(projectTaxonomy(project));
      const summaries = {};
      let i = 0;
      for (const brandId of brandIds) {
        ctx.checkCancel();
        const brand = repo.getBrand(brandId);
        if (!brand) continue;
        if (!brand.language?.affinity) { ctx.log(`${brand.name} 还没有设计语言画像，跳过（先做步骤 1）`, 'WARN'); continue; }
        const matches = [];
        const manualMap = repo.manualFor(project.id, brandId);
        const results = [];
        for (const p of items) {
          const m = scoreProduct(p.tags, brand.language);
          matches.push({ productId: p.id, ...m });
          const res = evaluateProduct({ product: p, tags: p.tags, grid: p.grid, match: m, brand: { name: brand.name, medianPrice: brand.medianPrice }, manual: manualMap[p.id] || {}, monthly: p.monthly, reviews: p.reviewStats, coreAxes }, project.params.funnel || {});
          repo.saveFunnel(project.id, brandId, p.id, res, manualMap[p.id] || {});
          results.push(res);
        }
        repo.saveMatches(project.id, brandId, matches);
        summaries[brand.name] = funnelSummary(results);
        const d = summaries[brand.name].destinations;
        ctx.log(`${brand.name}：${Object.entries(d).map(([k, v]) => `${k} ${v}`).join('，')}`);
        i += 1;
        ctx.progress(i, brandIds.length, `已比对 ${i}/${brandIds.length} 个品牌`);
      }
      updateOpportunities(project.id);
      repo.setStepState(project.id, 'funnel', { summaries, ranAt: new Date().toISOString() });
      const picks = Object.values(summaries).reduce((a, s) => a + (s.destinations['稳妥款'] || 0) + (s.destinations['可做款'] || 0) + (s.destinations['待供应链审查'] || 0), 0);
      notify(`「${project.name}」漏斗跑完：${Object.keys(summaries).length} 个品牌，候选 ${picks} 款待人工复核`);
      return { summary: `比对 ${Object.keys(summaries).length} 个品牌，候选 ${picks} 款`, summaries };
    },
  });

  // ---------- 步骤 5 竞品 ----------
  async function productImageBase64(product) {
    const url = coverRef(product) || product.images?.[0];
    if (!url) throw new Error('这款没有主图');
    const { buffer } = await loadImage(url);
    const small = await shrinkForReference(buffer);
    // Echotik 以图搜款上传上限约 2MB
    return { base64: small.buffer.toString('base64'), mime: imageInfo(small.buffer)?.mime || 'image/jpeg', bytes: small.buffer.length };
  }

  runner.register('competitors.collect', {
    title: '以图搜款补竞品', lane: 'browser',
    async run(ctx) {
      await prepareSelectionCovers(ctx);
      const ids = ctx.params.selectionIds || repo.listSelections(ctx.job.projectId).map((s) => s.id);
      const done = new Set(ctx.result.done || []);
      let n = 0;
      for (const id of ids) {
        ctx.checkCancel();
        n += 1;
        if (done.has(id)) continue;
        const sel = repo.getSelection(id);
        const product = sel && repo.getProduct(sel.productId);
        if (!product) continue;
        ctx.progress(n - 1, ids.length, `${sel.styleCode} 以图搜款`);
        let img;
        try { img = await productImageBase64(product); } catch (error) { ctx.log(`${sel.styleCode} 取主图失败：${error.message}`, 'WARN'); continue; }
        if (img.bytes > 1.95 * 1024 * 1024) ctx.log(`${sel.styleCode} 主图 ${(img.bytes / 1024 / 1024).toFixed(1)}MB，可能超过 Echotik 上传上限`, 'WARN');
        let out;
        try {
          out = await ego.echotikImageSearch({ taskSpace: spaceFor(ctx.job), background: true, imageBase64: img.base64, mime: img.mime, dateRange: ctx.params.dateRange || 90, perPage: 30, pages: ctx.params.pages || 2 });
        } catch (error) { ctx.setResult({ done: [...done] }); rethrowBrowser(error); }
        const rows = (out.pages || []).flatMap((pg) => pg.rows || []).map((r) => normalizeProduct(r, { source: 'echotik-image-search', dateRangeDays: Number(ctx.params.dateRange || 90) })).filter((r) => r && r.id !== product.id);
        const competitors = rows.map((r) => ({ id: r.id, title: r.title, shop: r.shop, price: r.price, shipping: r.shipping || 0, sales: r.sales_90d ?? r.sales_30d ?? 0, gmv: r.gmv_90d ?? r.gmv_30d, cover: r.cover_url, url: r.url }));
        const stats = competitorStats(competitors);
        const decision = pricingDecision({ price: stats.suggestedPrice, formula: sel.pricing?.formula || 'P001', weightKg: sel.pricing?.weightKg, heightCm: sel.pricing?.heightCm, qualityCostCny: sel.pricing?.qualityCostCny });
        repo.updateSelection(id, { competitors: { source: 'echotik-image-search', rows: competitors.slice(0, 60), stats, uploadUrl: out.upload?.url || '', collectedAt: new Date().toISOString() }, pricing: { ...sel.pricing, suggestedPrice: stats.suggestedPrice, decision: decision.ok ? decision : sel.pricing?.decision } });
        ctx.log(`${sel.styleCode}：${competitors.length} 个相似款，到手价 P50 $${stats.landedP50 ?? '-'}，低于 $15 的卖家 ${stats.cheapSellers ?? 0} 个${stats.crowded ? '（价格空间被挤压）' : ''}`);
        done.add(id);
        ctx.setResult({ done: [...done] });
        if (n < ids.length) await ctx.sleep(25000 + Math.floor(Math.random() * 5000));
      }
      return { summary: `补了 ${done.size} 款的竞品` };
    },
  });

  runner.register('competitors.recall', {
    title: 'EchoTik 单款多路竞品召回', lane: 'browser',
    async run(ctx) {
      const sel = repo.getSelection(ctx.params.selectionId);
      if (!sel || sel.projectId !== ctx.job.projectId) throw Error('打样款与项目不匹配');
      const product = repo.getProduct(sel.productId);
      if (!product || !hasCover(product)) throw Error('请先补齐目标款本地主图');
      const image = safeJoin(paths.data, product.cover_file);
      const source = join(paths.data, 'pricing-inputs', sel.id, 'style_tags.json');
      const cfg = existsSync(source) ? JSON.parse(readFileSync(source,'utf8')) : {};
      if ((cfg.target_id && String(cfg.target_id)!==String(product.id)) || (cfg.style_code && cfg.style_code!==sel.styleCode)) throw Error('款式配置与目标商品不符');
      if (!cfg.keywords_en?.length) {
        const rawTitle = String(product.title || '').toLowerCase();
        const segs = [...new Set(rawTitle.split(/[,;|]/).map((s) => s.trim()).filter((s) => s.split(/\s+/).length >= 2))];
        const garmentRe = /\b(dress(es)?|bikini|swimsuit|swimwear|tankini|monokini|one[\s-]?piece|bra|bralette|activewear|leggings?|shorts?|skirts?|skort|pants?|jeans?|trousers?|top|shirt|blouse|sweater|cardigan|hoodie|jacket|coat|vest|pajama|sleepwear|jumpsuit|romper|bodysuit|tights?|lingerie|set)\b/i;
        const matched = segs.filter((s) => garmentRe.test(s));
        cfg.keywords_en = matched.length ? matched.slice(0, 4) : (segs.length ? segs.slice(0, 3) : [rawTitle.split(/\s+/).slice(0, 6).join(' ').trim()].filter(Boolean));
        if (!cfg.keywords_en.length) throw Error('无法从商品标题提取英文检索关键词');
      }
      const projCat = repo.getProject(ctx.job.projectId)?.category || '';
      if (!cfg.category && projCat) cfg.category = projCat;
      ctx.checkCancel();
      const {runRecall} = await import('../../scripts/recall-pricing-ego.mjs');
      const outdir = join(paths.data,'pricing-runs',sel.id,ctx.job.id,'recall-'+Date.now());
      mkdirSync(outdir,{recursive:true});
      const tags = join(outdir,'style_tags.json');
      const axes = product?.tags?.axes || {};
      const styleSignature = cfg.style_signature && typeof cfg.style_signature === 'object'
        ? cfg.style_signature
        : {
            title: String(product.title || ''),
            keywords: cfg.keywords_en.join(' '),
            neckline: axes.neckline?.value || '',
            sleeve: axes.sleeve?.value || '',
            silhouette: axes.silhouette?.value || '',
            length: axes.length?.value || '',
            motif: axes.motif?.value || '',
          };
      writeFileSync(tags, JSON.stringify({ ...cfg, style_signature: styleSignature, target_id: product.id, style_code: sel.styleCode, source_image: image }), { flag: 'wx' });
      const poolInput = ctx.params.poolInput ? resolve(ctx.params.poolInput) : null;
      if (poolInput) {
        const dataRoot = resolve(paths.data);
        if (!poolInput.startsWith(dataRoot + sep)) throw Error('本地召回池必须位于项目data目录内');
        ctx.log(`${sel.styleCode} 复用本地多路候选池，不重复调用Ego搜索`);
      } else ctx.log(`${sel.styleCode} 原款优先融合召回：自带原款入池 → 原款销量下方「相似商品」→ 全量以图搜款(最多8页·不导出) → 高销二跳 + ${Math.min(2, cfg.keywords_en.length)} 组核心词补盲`);
      const allowClaim = Boolean(ctx.params.allowEgoClaim);
      const recallEgo = allowClaim ? {
        ...ego,
        echotikImageSearch: (o) => ego.echotikImageSearch({ ...o, allowClaim: true }),
        echotikRecallBatch: (o) => ego.echotikRecallBatch({ ...o, allowClaim: true }),
        echotikRecallPage: (o) => ego.echotikRecallPage({ ...o, allowClaim: true }),
      } : ego;
      const targetRow = {
        product_id: String(product.id),
        product_name: product.title || '',
        category: product.category || '',
        seller: product.shop || '',
        avg_price: product.price ?? '',
        real_price: product.price ?? '',
        total_sale_nd_cnt: product.sales_90d ?? product.sales_30d ?? 0,
        total_sale_cnt: product.sales_total ?? product.sales_90d ?? product.sales_30d ?? 0,
        total_sale_gmv_nd_amt: product.gmv_90d ?? product.gmv_30d ?? 0,
        cover_url: product.cover_url || '',
      };
      let status;
      try {
        status = await (deps.runRecall || runRecall)(
          {
            image, tags, outdir, space: spaceFor(ctx.job), python: config.python.bin, poolInput,
            targetFirst: ctx.params.targetFirst !== false,
            targetRow,
            similarLimit: Number(ctx.params.similarLimit ?? 50),
            includeImageSearch: ctx.params.includeImageSearch !== false,
            imagePages: Number(ctx.params.imagePages ?? 8),
            paceMs: Number(ctx.params.paceMs ?? 25000),
            jitterMs: Number(ctx.params.jitterMs ?? 5000),
            restEvery: Number(ctx.params.restEvery ?? 6),
            restMs: Number(ctx.params.restMs ?? 45000),
            maxKeywords: Number(ctx.params.maxKeywords ?? 2),
            maxSeeds: Number(ctx.params.maxSeeds ?? 2),
          },
          { ego: recallEgo, sleep: (ms) => ctx.sleep(ms) },
        );
      } catch (error) { rethrowBrowser(error); }
      ctx.checkCancel();
      if (!status?.complete || status.stopped) throw Error('多路召回未完成');
      const pool = JSON.parse(readFileSync(join(outdir,'expanded_pool.json'),'utf8'));
      if (!pool.complete || pool.stopped || !Array.isArray(pool.rows) || !pool.rows.length || pool.n!==pool.rows.length) throw Error('候选池为空或不完整');
      return {summary:`${sel.styleCode} 召回 ${pool.n} 款（尚未清洗）`,selectionId:sel.id,outdir,count:pool.n};
    },
  });

  // 第五步后半段：召回候选池接回原 Python 家族聚合、硬筛、年度补数、清洗、到手价与归因。
  runner.register('competitors.pricing', {
    title: '竞品年度补数与原 Python 清洗定价', lane: 'browser',
    async run(ctx) {
      const sel = repo.getSelection(ctx.params.selectionId);
      if (!sel || sel.projectId !== ctx.job.projectId) throw Error('打样款与项目不匹配');
      const product = repo.getProduct(sel.productId);
      if (!product || !hasCover(product)) throw Error('请先补齐目标款本地主图');
      const recallDir = ctx.params.recallDir ? resolve(String(ctx.params.recallDir)) : '';
      const dataRoot = resolve(paths.data) + sep;
      const latestPricing = !recallDir ? findLatestPricingWorkdir(paths.data, sel) : '';
      const effectiveRecallDir = recallDir || (latestPricing ? resolve(latestPricing, '..') : '');
      if (!effectiveRecallDir || !effectiveRecallDir.startsWith(dataRoot) || !existsSync(join(effectiveRecallDir, 'expanded_pool.json'))) throw Error('缺少本轮召回结果（expanded_pool.json），请先执行「① 多路召回」');
      const prepared = join(paths.data, 'pricing-inputs', sel.id);
      mkdirSync(prepared, { recursive: true });
      const projCat = String(repo.getProject(ctx.job.projectId)?.category || '').trim();
      const isNonDressProj = Boolean(projCat) && !/连衣裙|礼服|婚纱|伴娘|dress/i.test(projCat);
      const defaultFormCfg = isNonDressProj
        ? {
            allow_non_dress: true,
            target_category: projCat,
            global_exclude: [
              're:\\bkids?\\b', 're:\\bchildren\\b', 're:\\btoddler\\b',
              're:\\bbaby\\b(?!\\s*doll)', 're:\\binfant\\b',
              're:\\bcostume\\b', 're:\\bcosplay\\b',
              're:\\b(necklace|jewelry|bracelet|earrings?)\\s+(set|included)\\b',
            ],
            hard_exclude: [],
            form_rules: [],
            brand_kw: [],
            target_name_kw: [],
          }
        : { hard_exclude: [], form_rules: [], brand_kw: [], target_name_kw: [] };
      const formPath = join(prepared, 'form_config.json');
      const existingForm = existsSync(formPath) ? JSON.parse(readFileSync(formPath, 'utf8')) : null;
      const isEmptyLegacyForm = existingForm && !(existingForm.form_rules || []).length && !(existingForm.hard_exclude || []).length && !existingForm.allow_non_dress;
      if (!existingForm || (isNonDressProj && isEmptyLegacyForm)) {
        writeFileSync(formPath, JSON.stringify(defaultFormCfg, null, 2));
        ctx.log(`已按「${projCat || '默认'}」品类初始化形态筛选配置 ${formPath}`, 'INFO');
      }
      const stylePath = existsSync(join(effectiveRecallDir, 'style_tags.json')) ? join(effectiveRecallDir, 'style_tags.json') : join(prepared, 'style_tags.json');
      if (!existsSync(stylePath)) {
        const autoKw = [...new Set(String(product.title || '').toLowerCase().split(/[,;|]/).map((s) => s.trim()).filter((s) => s.split(/\s+/).length >= 2))].slice(0, 4);
        writeFileSync(stylePath, JSON.stringify({ style_code: sel.styleCode, target_id: product.id, category: projCat, style_signature: flatAxes(product.tags || {}), keywords_en: autoKw, must_have: [] }, null, 2));
      }
      const dir = await ensureSkill('echotik-pricing-workflow_20261127_fixed(Echotik的采集skill）', 'echotik-pricing-workflow', join(config.repoDataDir, '5将选出的产品补充一轮竞品数据', 'echotik-pricing-workflow_20261127_fixed(Echotik的采集skill）.zip'));
      const workDir = join(effectiveRecallDir, 'pricing');
      mkdirSync(workDir, { recursive: true });
      const targetImage = safeJoin(paths.data, product.cover_file);
      const baseDate = ctx.params.baseDate || latestCompleteBaseDate();
      const paidIds = Array.isArray(ctx.params.paidIds) ? ctx.params.paidIds : String(ctx.params.paidIds || '').split(/[\s,，]+/).filter(Boolean);
      ctx.log(`${sel.styleCode} 第五步流程（纯 EchoTik · 不导出数据）：多路召回 → 家族聚合 → 形态硬筛 → 直读页面366天总销售额/运费 → 四维骨架清洗 → 定价决策报告`);
      const out = await runCompetitorPricing({
        ctx, ego, sel, product, recallDir: effectiveRecallDir, workDir, skillDir: dir, formPath, stylePath, targetImage, baseDate,
        space: spaceFor(ctx.job), pythonBin: config.python.bin, allowClaim: Boolean(ctx.params.allowEgoClaim),
        paidIds, verifyTkPdp: false, includeTkSearch: false, includeTrend: Boolean(ctx.params.includeTrend),
      });
      const saved = repo.updateSelection(sel.id, {
        competitors: { ...(sel.competitors?.yearReference ? { yearReference: sel.competitors.yearReference } : {}), ...out.pricing },
        pricing: { ...sel.pricing, ...(paidIds.length ? { paidIds } : {}), ...(out.suggestPrice != null ? { suggestedPrice: out.suggestPrice } : {}) },
      });
      if (saved?.competitors?.workdir !== out.workdir) throw new Error('定价结果写回失败');
      return { summary: out.summary, workdir: out.workdir, complete: out.complete, suggestPrice: out.suggestPrice, stats: out.pricing.stats };
    },
  });

  // 流程 B 增量核验：对清洗后入围的核心/参考竞品低频打开 TK 详情页拿一手现价/划线价/运费/累计已售/高清图，并刷新融合报告
  runner.register('competitors.tk_verify', {
    title: 'TK 详情页一手核验与对账（流程B）', lane: 'browser',
    async run(ctx) {
      const sel = repo.getSelection(ctx.params.selectionId);
      if (!sel || sel.projectId !== ctx.job.projectId) throw Error('打样款与项目不匹配');
      const product = repo.getProduct(sel.productId);
      const workDir = findLatestPricingWorkdir(paths.data, sel);
      if (!workDir) throw Error('尚无 366 天定价目录，请先运行「② 366天补数与清洗」');
      const cleanPath = join(workDir, 'step1_clean.json');
      if (!existsSync(cleanPath)) throw Error('缺少 step1_clean.json，请先完成 366 天清洗');
      const clean = JSON.parse(readFileSync(cleanPath, 'utf8'));
      const shortlist = [
        ...(clean.anchor || []).map((r) => String(r.id)),
        ...(clean.degraded_pool || []).slice(0, Number(ctx.params.maxRef || 10)).map((r) => String(r.id)),
        ...(clean.visual_review_pool || []).slice(0, Number(ctx.params.maxVisual || 6)).map((r) => String(r.id)),
      ];
      ctx.log(`${sel.styleCode} 开始流程 B：对入围的 ${shortlist.length} 款执行 TK 详情页低频一手核验（间隔 25 秒防限流，已核验款自动复用）`);
      const res = await runTkPdpVerification({
        ctx, ego, workDir, targetId: String(sel.productId), ids: shortlist,
        space: spaceFor(ctx.job), allowClaim: Boolean(ctx.params.allowEgoClaim),
        paceMs: Number(ctx.params.paceMs ?? 25_000), maxItems: Number(ctx.params.maxItems ?? 18),
      });
      const dir = await ensureSkill('echotik-pricing-workflow_20261127_fixed(Echotik的采集skill）', 'echotik-pricing-workflow', join(config.repoDataDir, '5将选出的产品补充一轮竞品数据', 'echotik-pricing-workflow_20261127_fixed(Echotik的采集skill）.zip'));
      const recallDir = resolve(workDir, '..');
      const prepared = join(paths.data, 'pricing-inputs', sel.id);
      const stylePath = existsSync(join(recallDir, 'style_tags.json')) ? join(recallDir, 'style_tags.json') : join(prepared, 'style_tags.json');
      const targetImage = existsSync(join(workDir, 'images', `${sel.productId}.webp`)) ? join(workDir, 'images', `${sel.productId}.webp`) : (hasCover(product) ? safeJoin(paths.data, product.cover_file) : '');
      const reports = await generatePricingReports({
        workDir, skillDir: dir, pythonBin: config.python.bin, styleCode: sel.styleCode, productTitle: product?.cn_name || product?.title || sel.styleCode,
        targetId: String(sel.productId), targetImage, stylePath, ctx,
      });
      return { summary: `TK 详情页核验完成：新抓 ${res.fetched}、复用 ${res.reused}、失败 ${res.failed}；已刷新融合定价决策报告`, ...res, reports };
    },
  });

  // 本地回放重算（0 次网络请求）：复用已落盘 366 天断点，支持补填已出收款锚点 --paid-ids，重出宽表、清洗、到手价与两份 HTML 报告
  runner.register('competitors.replay', {
    title: '第五步本地回放重算与出报告（0重爬）', lane: 'python',
    async run(ctx) {
      const sel = repo.getSelection(ctx.params.selectionId);
      if (!sel || sel.projectId !== ctx.job.projectId) throw Error('打样款与项目不匹配');
      const product = repo.getProduct(sel.productId);
      const workDir = findLatestPricingWorkdir(paths.data, sel);
      if (!workDir) throw Error('该款尚无已落盘的 366 天缓存（longwindow.json），请先执行年度补数');
      const recallDir = resolve(workDir, '..');
      const prepared = join(paths.data, 'pricing-inputs', sel.id);
      const formPath = join(prepared, 'form_config.json');
      const stylePath = existsSync(join(recallDir, 'style_tags.json')) ? join(recallDir, 'style_tags.json') : join(prepared, 'style_tags.json');
      const dir = await ensureSkill('echotik-pricing-workflow_20261127_fixed(Echotik的采集skill）', 'echotik-pricing-workflow', join(config.repoDataDir, '5将选出的产品补充一轮竞品数据', 'echotik-pricing-workflow_20261127_fixed(Echotik的采集skill）.zip'));
      const lwPath = join(workDir, 'longwindow.json');
      const lw = JSON.parse(readFileSync(lwPath, 'utf8'));
      let spikeFixed = 0;
      for (const r of lw.rows || []) {
        const tv = r.trend_validation || {};
        if (tv.overview_q != null && tv.daily_sum != null) {
          const rq = resolveYearQuantity(tv.daily_sum, tv.overview_q, tv.overview_display || r.year_overview?.salesDisplay || '');
          if (rq.spikeDetected) spikeFixed += 1;
          r.q = rq.q; r.q366 = rq.q;
          r.trend_note = rq.spikeDetected ? `日趋势累计 ${tv.daily_sum} 含跳变，已按概览 ${rq.q} 对齐` : '';
          r.trend_validation = { ...tv, q_source: rq.source, spike_detected: rq.spikeDetected };
        }
      }
      writeFileSync(lwPath, JSON.stringify(lw));
      const paidList = Array.isArray(ctx.params.paidIds) ? ctx.params.paidIds : String(ctx.params.paidIds || '').split(/[\s,，]+/);
      const win = lw.window_366d || {};
      const rangeArg = win.start_date && win.end_date ? `${win.start_date.replaceAll('-', '/')}-${win.end_date.replaceAll('-', '/')}` : '';
      const targetFile = join(workDir, 'images', `${sel.productId}.webp`);
      const { clean, landed, reports, suggested, competitorRows, stats, cleanPaidIds } = await runPricingCleanAndReport({
        ctx, workDir, skillDir: dir, pythonBin: config.python.bin, formPath, stylePath,
        styleCode: sel.styleCode, productTitle: product?.cn_name || product?.title || sel.styleCode,
        targetId: String(sel.productId), targetFile, product, baseDate: lw.base_date || '', rangeArg, paidIds: paidList, yearRows: lw.rows || [],
      });
      repo.updateSelection(sel.id, {
        competitors: {
          ...(sel.competitors?.yearReference ? { yearReference: sel.competitors.yearReference } : {}),
          source: 'echotik-tk-combined',
          rows: competitorRows,
          stats,
          step2: { suggest_price: suggested, landed_p25: landed.landed_p25, landed_p50: landed.landed_p50, landed_p75: landed.landed_p75, n: landed.n, ship_estimate: landed.ship_estimate, annual_avg_price: reports.reportMeta?.champAnnualAvg ?? null, season: reports.reportMeta?.season || null },
          clean: { counts: clean.counts || {}, degraded_n: (clean.degraded_pool || []).length, observe_n: (clean.observe_pool || []).length },
          reports: { pricingHtml: Boolean(reports.reportHtmlPath), funnelHtml: Boolean(reports.funnelHtmlPath) },
          workdir: workDir, jobId: ctx.job.id, collectedAt: new Date().toISOString(),
        },
        pricing: { ...sel.pricing, ...(cleanPaidIds.length ? { paidIds: cleanPaidIds } : {}), ...(suggested != null ? { suggestedPrice: suggested } : {}) },
      });
      return { summary: `本地回放完成（0网络请求）：${(lw.rows || []).length} 款${spikeFixed ? `，跳变对齐 ${spikeFixed} 款` : ''}，建议价 $${suggested ?? '-'}（全年均价 $${reports.reportMeta?.champAnnualAvg ?? '-'}），已生成融合报告与全漏斗可视化`, workdir: workDir, reports };
    },
  });

  runner.register('competitors.year', {
    title: 'EchoTik 年度竞品单款核验', lane: 'browser',
    async run(ctx) {
      const sel = repo.getSelection(ctx.params.selectionId);
      const id = String(ctx.params.candidateId || '');
      if (!sel || sel.projectId !== ctx.job.projectId || !/^QYFTK\d+$/.test(sel.styleCode) || !/^\d{10,25}$/.test(id) || id === sel.productId) throw new Error('打样款或候选商品无效');
      const { start, end } = ctx.params;
      const prepared = join(paths.data, 'pricing-inputs', sel.id);
      const input = join(prepared, 'candidates.json');
      if (!existsSync(input)) throw new JobBlocked('该款尚无原流程预筛资料，不能直接运行年度核验', 'PRICING_INPUT_MISSING');
      const doc = JSON.parse(readFileSync(input, 'utf8'));
      const rows = [sel.productId, id].map(pid => {
        const hits = doc.rows.filter(r => r.id === pid);
        if (hits.length !== 1) throw new Error('预筛资料中未找到唯一的目标或候选：' + pid);
        return hits[0];
      });
      const dir = await ensureSkill('echotik-pricing-workflow_20261127_fixed(Echotik的采集skill）', 'echotik-pricing-workflow', join(config.repoDataDir, '5将选出的产品补充一轮竞品数据', 'echotik-pricing-workflow_20261127_fixed(Echotik的采集skill）.zip'));
      const work = join(paths.data, 'pricing-runs', ctx.job.id);
      const imgdir = join(work, 'images');
      mkdirSync(imgdir, { recursive: true });
      for (const pid of [sel.productId, id]) copyFileSync(join(prepared, `${pid}.webp`), join(imgdir, `${pid}.webp`));
      const form = join(prepared, 'form_config.json'), style = join(prepared, 'style_tags.json');
      if (!existsSync(form) || !existsSync(style)) throw new Error('缺少原清洗配置');
      ctx.checkCancel();
      let captured;
      try { captured = await ego.echotikYearOverview({ taskSpace: spaceFor(ctx.job), background: true, allowClaim: Boolean(ctx.params.allowEgoClaim), productId: id, start, end, includeTrend: true, signal: ctx.signal }); }
      catch (error) { rethrowBrowser(error); }
      ctx.checkCancel();
      if (captured.productId !== id || captured.start !== start || captured.end !== end) throw new Error('年度采集商品或日期不匹配');
      const q = parseNumber(captured.salesDisplay), g = parseNumber(captured.gmvUsdDisplay);
      if (q == null || g == null || q < 0 || g < 0 || !Array.isArray(captured.trend)) throw new Error('缺少可用年度概览或趋势');
      const daily = captured.trend.filter(r => String(r.legend).includes('日销量'));
      const dates = new Map(daily.map(r => [r.axis_x, parseNumber(r.axis_y)]));
      const from = Date.parse(start.replaceAll('/', '-') + 'T00:00:00Z'), to = Date.parse(end.replaceAll('/', '-') + 'T00:00:00Z');
      const days = (to - from) / 86400000 + 1;
      if (![366, 367].includes(days) || daily.length !== days || dates.size !== days) throw new Error('年度日销量缺日或重复，拒绝降级写回');
      for (let day = from; day <= to; day += 86400000) {
        const v = dates.get(new Date(day).toISOString().slice(0, 10));
        if (!Number.isFinite(v) || v < 0) throw new Error('年度日销量日期或数值无效');
      }
      const bin = config.python.bin;
      const trend = legacyParse(bin, { action: 'trend', raw: captured.trend });
      const trendSales = [...dates.values()].reduce((a, b) => a + b, 0);
      if (trend.daily.length !== days || trend.monthly.reduce((a, b) => a + b.sale_cnt, 0) !== trendSales) throw new Error('原 Python 月聚合与逐日销量不一致');
      // 只核验一个竞品；目标款主图用于比对，不将目标款的 90 天指标当作年度指标。
      const { _raw, ...candidate } = rows[1];
      const enriched = join(work, 'year-enriched.json'), output = join(work, 'step1_clean.json');
      writeFileSync(enriched, JSON.stringify({ rows: [{ ...candidate, q, gmv: g, q366: q, gmv366: g, sales_trend_monthly: trend.monthly, sales_trend_daily: trend.daily }] }, null, 2));
      ctx.log(`采得 ${days} 个日销量点，合计 ${trendSales} 件；开始原 Python 清洗（不连接 9222）`);
      await runPython({ bin, script: join(dir, 'scripts', 'step1_clean.py'), cwd: dir, args: [enriched, output, '--config', form, '--skeleton', style, '--target-id', sel.productId, '--target-img', join(imgdir, `${sel.productId}.webp`), '--imgdir', imgdir], signal: ctx.signal, timeoutMs: 120000, onLine: (l, lv) => ctx.log(l, lv) });
      const clean = JSON.parse(readFileSync(output, 'utf8'));
      const audit = csvObjects(readFileSync(join(work, 'step1_clean_log.csv'), 'utf8')).find(r => r['商品ID'] === id);
      const activeMonths = parseNumber(audit?.['活跃月数']), gateQ = parseNumber(audit?.['适用销量门槛']), gateG = parseNumber(audit?.['适用GMV门槛']);
      if (!audit || [activeMonths, gateQ, gateG].some(v => v == null)) throw new Error('原清洗没有返回该候选的门槛审计');
      const classified = [...(clean.degraded_pool || []), ...(clean.anchor || []), ...(clean.skeleton_grade || [])].find(r => r.id === id);
      const yearReference = { productId: id, title: candidate.name, start, end, salesDisplay: captured.salesDisplay, gmvUsdDisplay: captured.gmvUsdDisplay,
        trendSales, days, activeMonths, gateQ, gateG, grade: classified?.grade || audit['骨架等级'] || '未入选', reason: classified?.reason || classified?.grade_reason || audit['排除码'] || '',
        precision: captured.precision, source: captured.source, pricingEligible: false, jobId: ctx.job.id, collectedAt: new Date().toISOString() };
      ctx.checkCancel();
      const saved = repo.updateSelection(sel.id, { competitors: { ...(sel.competitors || {}), yearReference } });
      if (saved?.competitors?.yearReference?.jobId !== ctx.job.id) throw new Error('年度核验结果写回失败');
      return { summary: `单款年度核验完成：${yearReference.grade}，仅供参考，不参与定价`, yearReference };
    },
  });

  runner.register('competitors.python', {
    title: 'Echotik 三步定价（Python skill）', lane: 'python',
    async run(ctx) {
      const sel = repo.getSelection(ctx.params.selectionId);
      if (!sel) throw new Error('打样名单里没有这款');
      ctx.checkCancel();
      ctx.log('预检旧 Python 入口：仅检查依赖和本机9222调试服务；这不是详情页可见推荐路线，也不会解除网站额度限制。');
      const preflight = await (deps.pricingPythonPreflight || pricingPythonPreflight)({ bin: config.python.bin, signal: ctx.signal });
      ctx.checkCancel();
      if (!preflight.ok) { ctx.setResult({ preflight }); throw new JobBlocked(preflight.error, preflight.code); }
      ctx.log(`Python 预检通过：${preflight.executable}（${preflight.version}），${preflight.browser}；网站登录及权限尚未验证。`);
      const dir = await ensureSkill('echotik-pricing-workflow_20261127_fixed(Echotik的采集skill）', 'echotik-pricing-workflow', join(config.repoDataDir, '5将选出的产品补充一轮竞品数据', 'echotik-pricing-workflow_20261127_fixed(Echotik的采集skill）.zip'));
      const work = join(paths.data, 'pricing-runs', `${sel.styleCode}_${ctx.job.id}`);
      mkdirSync(work, { recursive: true });
      const product = repo.getProduct(sel.productId);
      const image = join(work, 'target.jpg');
      const { buffer } = await loadImage(ctx.params.imageUrl || coverRef(product));
      writeFileSync(image, buffer);
      const configPath = join(work, 'form_config.json');
      const stylePath = join(work, 'style_tags.json');
      const paidPath = join(work, 'paid_ids.json');
      writeFileSync(configPath, JSON.stringify(ctx.params.formConfig || { hard_exclude: [], form_rules: [], brand_kw: [], target_name_kw: [] }, null, 2));
      writeFileSync(stylePath, JSON.stringify(ctx.params.styleTags || { style_signature: {}, keywords_en: [], keywords_cn: [], must_have: [] }, null, 2));
      writeFileSync(paidPath, JSON.stringify(ctx.params.paidIds || [], null, 2));
      const args = ['--image', image, '--config', configPath, '--style-tags', stylePath, '--workdir', work, '--product', sel.styleCode, '--py', config.python.bin, ...(ctx.params.paidIds?.length ? ['--paid-ids', paidPath] : ['--no-paid-ok'])];
      ctx.log('需要主机上开着带远程调试端口的 Edge/Chrome（127.0.0.1:9222）并已登录 Echotik，见 docs/真机核对清单.md');
      await runPython({ bin: config.python.bin, script: join(dir, 'scripts', 'run_all.py'), args, cwd: dir, timeoutMs: config.python.timeoutMs, signal: ctx.signal, onLine: (l, lv) => ctx.log(l, lv) });
      const step2 = existsSync(join(work, 'step2_landed.json')) ? JSON.parse(readFileSync(join(work, 'step2_landed.json'), 'utf8')) : null;
      const step1 = existsSync(join(work, 'step1_clean.json')) ? JSON.parse(readFileSync(join(work, 'step1_clean.json'), 'utf8')) : null;
      const competitors = (step2?.rows || step1?.anchor || []).map((r) => ({ id: String(r.id), title: r.name, shop: r.shop || r.seller, price: r.price, shipping: r.ship_amount ?? r.shipping_price ?? 0, sales: r.q ?? r.q366 ?? 0, gmv: r.g ?? r.gmv366, grade: r.grade }));
      const stats = competitorStats(competitors);
      const suggested = step2?.suggest_price ?? stats.suggestedPrice;
      repo.updateSelection(sel.id, { competitors: { source: 'echotik-pricing-workflow', rows: competitors, stats, step2: step2 && { suggest_price: step2.suggest_price, landed_p25: step2.landed_p25, landed_p50: step2.landed_p50, landed_p75: step2.landed_p75 }, workdir: work, collectedAt: new Date().toISOString() }, pricing: { ...sel.pricing, suggestedPrice: suggested } });
      return { summary: `建议价 $${suggested ?? '-'}，样本 ${competitors.length} 个`, workdir: work };
    },
  });

  // ---------- 步骤 6 素材 ----------
  runner.register('assets.collect', {
    title: '整理 TK 图片视频链接', lane: 'browser',
    async run(ctx) {
      const ids = ctx.params.selectionIds || repo.listSelections(ctx.job.projectId).map((s) => s.id);
      const useBrowser = ctx.params.browser !== false && !config.ego.disabled;
      let n = 0;
      for (const id of ids) {
        ctx.checkCancel();
        const sel = repo.getSelection(id);
        const product = sel && repo.getProduct(sel.productId);
        if (!product) continue;
        n += 1;
        ctx.progress(n - 1, ids.length, `${sel.styleCode} 整理素材`);
        let media = null;
        if (useBrowser) {
          try {
            const out = await ego.echotikProductMedia({ taskSpace: spaceFor(ctx.job), background: true, productIds: [product.id], trend: true, videoLimit: 20 });
            media = out.items?.[0] || null;
          } catch (error) {
            if (BLOCKING.has(egoErrorCode(error.message))) rethrowBrowser(error);
            ctx.log(`${sel.styleCode} 浏览器取素材失败，只用已有图片：${error.message}`, 'WARN');
          }
        }
        if (useBrowser && (media?.videos?.error || media?.videos?.status !== 200 || Number(media?.videos?.code) !== 0 || !Array.isArray(media?.videos?.data))) {
          throw new Error(`${sel.styleCode} 视频采集失败：${media?.videos?.error || media?.videos?.msg || '未取得有效视频列表'}`);
        }
        const videos = media?.videos?.data || [];
        const pageImages = media?.page?.images || [];
        // 详情页已经逐日读过销量的，月销以页面为准，接口趋势不再覆盖
        if (media?.trend?.monthly && Object.keys(media.trend.monthly).length) {
          if (repo.hasDailySales(product.id)) ctx.log(`${sel.styleCode} 已有详情页逐日销量，接口趋势不覆盖月销`);
          else repo.mergeProductEnrichment(product.id, { monthly: media.trend.monthly });
        }
        if (media) repo.mergeProductEnrichment(product.id, { media: { videos: videos.length, images: pageImages.length, listedAt: media.page?.listedAt || '', collectedAt: new Date().toISOString() } });
        // 链接
        repo.addAsset({ selectionId: id, productId: product.id, kind: 'link', url: `https://shop.tiktok.com/view/product/${product.id}?region=US`, label: 'TikTok 商品页', source: 'tk' });
        repo.addAsset({ selectionId: id, productId: product.id, kind: 'link', url: product.url || `${config.echotik.base}/products/${product.id}`, label: 'Echotik 商品页', source: 'echotik' });
        for (const v of videos.slice(0, 20)) {
          const vid = v.video_id || v.id || v.vid;
          const handle = v.unique_id || v.handle || v.influencer?.unique_id || '';
          const url = v.video_url || (vid && handle ? `https://www.tiktok.com/@${handle}/video/${vid}` : vid ? `https://www.tiktok.com/video/${vid}` : '');
          if (!url) continue;
          repo.addAsset({ selectionId: id, productId: product.id, kind: 'video', url, label: String(v.video_desc || v.title || '').slice(0, 80), source: 'echotik', meta: { views: v.play_count ?? v.views, sales: v.sales ?? v.total_sale_cnt, likes: v.digg_count ?? v.likes, handle, publishedAt: v.create_time || v.publish_at || '' } });
        }
        // 图片：主图 + 规格图 + 详情页里的图，下载到本地并按 {款号}_{tkId}_ref_{n} 命名
        const urls = [...new Set([product.cover_url, ...(product.images || []), ...pageImages].filter((u) => /^https?:/.test(u || '')))].slice(0, Number(ctx.params.maxImages || 16));
        const dir = join(paths.assets, id);
        mkdirSync(dir, { recursive: true });
        const images = repo.listAssets(id).filter(a => a.kind === 'tk_image');
        let k = images.length;
        const digest = bytes => createHash('sha256').update(bytes).digest('hex');
        const hashes = new Set(), savedUrls = new Set();
        for (const a of images) {
          if (!a.localPath || basename(a.localPath) !== a.localPath) continue;
          const path = join(dir, a.localPath);
          if (!existsSync(path)) continue;
          const bytes = readFileSync(path);
          if (!bytes.length) continue;
          hashes.add(digest(bytes));
          savedUrls.add(a.url);
        }
        for (const url of urls) {
          if (savedUrls.has(url)) continue;
          try {
            // 主图用导入时存在主机上的那张（原链接可能已经过期）
            const { buffer, info } = await loadImage(url === product.cover_url && hasCover(product) ? coverRef(product) : url);
            const hash = digest(buffer);
            if (hashes.has(hash)) continue;
            let file;
            do {
              k += 1;
              file = `${sel.styleCode}_${product.id}_ref_${k}.${info.format === 'jpeg' ? 'jpg' : info.format}`;
            } while (existsSync(join(dir, file)));
            writeFileSync(join(dir, file), buffer, { flag: 'wx' });
            hashes.add(hash);
            repo.addAsset({ selectionId: id, productId: product.id, kind: 'tk_image', url, localPath: file, label: `TK 参考图 ${k}`, source: 'tk', meta: { width: info.width, height: info.height, bytes: buffer.length } });
          } catch (error) {
            repo.addAsset({ selectionId: id, productId: product.id, kind: 'tk_image', url, label: '下载失败（只保留链接）', source: 'tk', meta: { error: error.message } });
            ctx.log(`${sel.styleCode} 下载图片失败 ${url.slice(0, 80)}：${error.message}`, 'WARN');
          }
        }
        const assets = repo.listAssets(id);
        repo.updateSelection(id, { fusion: { ...sel.fusion, assetCount: assets.filter((a) => a.kind === 'tk_image' && a.localPath).length, videoCount: assets.filter((a) => a.kind === 'video').length } });
        ctx.log(`${sel.styleCode}：图片 ${assets.filter((a) => a.kind === 'tk_image').length} 张，视频 ${assets.filter((a) => a.kind === 'video').length} 条`);
      }
      return { summary: `整理了 ${n} 款的素材` };
    },
  });

  // ---------- 步骤 7 生图 ----------
  runner.register('seedream.generate', {
    title: 'Seedream 生图', lane: 'seedream',
    async run(ctx) {
      const gen = repo.getGeneration(ctx.params.generationId);
      if (!gen) throw new Error('生图记录不存在');
      if (gen.status === 'done') return { summary: '已经生成过' };
      if (['uncertain'].includes(gen.status) && !ctx.params.confirmRetry) throw new Error('上次请求结果不确定（可能已产生费用），请先核对，确认后再重新提交');
      repo.updateGeneration(gen.id, { status: 'running', jobId: ctx.job.id });
      const references = [];
      for (const [i, ref] of gen.refs.entries()) {
        let buffer;
        if (ref.assetId) {
          const asset = repo.getAsset(ref.assetId);
          if (asset?.localPath) buffer = readFileSync(assetFile(paths, asset));
          else if (asset?.url) buffer = (await fetchRemote(asset.url)).buffer;
        } else if (ref.generationId) {
          const g = repo.getGeneration(ref.generationId);
          if (g?.outputPath) buffer = readFileSync(g.outputPath);
        } else if (ref.upload) buffer = readFileSync(join(paths.uploads, basename(ref.upload)));
        else if (ref.url) buffer = (await fetchRemote(ref.url)).buffer;
        if (!buffer) throw new Error(`图${i + 1} 读不到`);
        const small = await shrinkForReference(buffer);
        references.push({ buffer: small.buffer, label: ref.label || '' });
      }
      const sel = gen.selectionId ? repo.getSelection(gen.selectionId) : null;
      const outDir = join(paths.generations, gen.selectionId || 'free');
      ctx.log(`提交 Seedream：${gen.quality || ''} ${gen.ratio || gen.size}，参考图 ${references.length} 张`);
      try {
        const out = await seedream.generate({ id: gen.id, prompt: gen.prompt, quality: gen.quality, ratio: gen.ratio, width: gen.size && !gen.ratio ? gen.size.split('x')[0] : undefined, height: gen.size && !gen.ratio ? gen.size.split('x')[1] : undefined, references, outDir, baseName: `${sel?.styleCode || 'FREE'}_${gen.kind}_${gen.id}`, signal: ctx.signal });
        repo.updateGeneration(gen.id, { status: 'done', requestId: out.requestId, usage: out.usage, outputPath: out.outputPath, metadataPath: out.metadataPath, width: out.width, height: out.height, size: out.size, finishedAt: new Date().toISOString(), error: out.warnings.join('；') });
        for (const w of out.warnings) ctx.log(w, 'WARN');
        return { summary: `生成 ${out.width}×${out.height}，请求 ID ${out.requestId || '无'}`, requestId: out.requestId };
      } catch (error) {
        const code = error instanceof SeedreamError ? error.code : 'ERROR';
        repo.updateGeneration(gen.id, { status: code === 'UNCERTAIN' ? 'uncertain' : 'failed', errorCode: code, error: error.message, requestId: error.requestId || '', metadataPath: error.metadataPath || '', finishedAt: new Date().toISOString() });
        throw error;
      }
    },
  });

  // ---------- 步骤 8 文案 ----------
  runner.register('copy.generate', {
    title: '卖点文案', lane: 'llm',
    async run(ctx) {
      const ids = ctx.params.selectionIds || repo.listSelections(ctx.job.projectId).map((s) => s.id);
      const brandNames = repo.listBrands().map((b) => b.name);
      let n = 0;
      for (const id of ids) {
        ctx.checkCancel();
        const context = selectionContext(repo, id, taxonomies);
        if (!context) continue;
        const existing = context.selection.copy?.dossier || {};
        if (existing.sellingPoints?.positioning?.en && !ctx.params.force) { ctx.log(`${context.selection.styleCode} 已有文案，跳过（勾选“重写”可覆盖）`); continue; }
        const dossier = buildDossier({ ...context, existing });
        let generated;
        let source = 'llm';
        if (llm.configured) {
          try {
            const reply = await llm.chat([{ role: 'user', content: copyPrompt(dossier, { brandNames }) }], { json: true, maxTokens: 3500, temperature: 0.5, signal: ctx.signal });
            generated = reply.json;
            if (!generated) throw new Error('模型没有返回 JSON');
          } catch (error) { ctx.log(`${context.selection.styleCode} 大模型生成失败，改用模板草稿：${error.message}`, 'WARN'); }
        }
        if (!generated) { generated = templateCopy(dossier); source = 'template'; }
        dossier.sellingPoints = { ...dossier.sellingPoints, ...generated, forbidden: dossier.sellingPoints.forbidden };
        const warnings = complianceCheck(dossier.sellingPoints, { brandNames });
        repo.updateSelection(id, { copy: { dossier, source, warnings, generatedAt: new Date().toISOString() } });
        n += 1;
        ctx.progress(n, ids.length, `${context.selection.styleCode} 文案${warnings.length ? `（${warnings.length} 条合规提醒）` : ''}`);
      }
      return { summary: `写了 ${n} 款的文案${llm.configured ? '' : '（没配大模型，用模板草稿）'}` };
    },
  });

  // ---------- 已有 skill 压缩包：首次用到时解压到 data/skills ----------
  async function ensureSkill(folder, inner, zipPath) {
    const target = join(config.python.skillsDir, folder);
    const dir = join(target, inner);
    if (existsSync(dir)) return dir;
    if (!existsSync(zipPath)) throw new Error(`找不到 skill 压缩包：${zipPath}（在主机的仓库目录运行 ${LFS_PULL}）`);
    const zip = readFileSync(zipPath);
    if (isLfsPointer(zip)) throw new Error(lfsHint(basename(zipPath)));
    const files = unzip(zip);
    for (const [name, data] of Object.entries(files)) {
      if (name.endsWith('/')) continue;
      const out = join(target, name);
      if (!out.startsWith(target)) continue;
      mkdirSync(join(out, '..'), { recursive: true });
      writeFileSync(out, data);
    }
    if (!existsSync(dir)) throw new Error(`解压后没找到 ${dir}`);
    return dir;
  }

  return { updateOpportunities, ensureSkill };
}

/** 素材的本地文件：挂在打样名单上的在 data/assets/<selectionId>/，自由上传的在 data/uploads/。 */
export function assetFile(paths, asset) {
  return asset.selectionId ? join(paths.assets, asset.selectionId, basename(asset.localPath)) : join(paths.uploads, basename(asset.localPath));
}

/** 一款打样名单的全部上下文（档案、溶图、定价页面都用）。 */
export function selectionContext(repo, selectionId, taxonomies = null) {
  const selection = repo.getSelection(selectionId);
  if (!selection) return null;
  const product = repo.getProduct(selection.productId) || {};
  const brand = selection.brandId ? repo.getBrand(selection.brandId) : null;
  const match = selection.brandId ? repo.listMatches(selection.projectId, { brandId: selection.brandId, productId: selection.productId })[0] || {} : {};
  // 矩阵式（v5）的结论存在 brand_id = matrix 下；没有再看旧漏斗里这个品牌的结论
  const funnel = repo.getFunnel(selection.projectId, MATRIX_BRAND, selection.productId) || (selection.brandId ? repo.getFunnel(selection.projectId, selection.brandId, selection.productId) : null) || {};
  return {
    selection, product, tags: product.tags || {}, grid: product.grid || {}, match, funnel,
    brand: brand ? { id: brand.id, name: brand.name, medianPrice: brand.medianPrice, url: brand.url, language: brand.language } : {},
    pricing: selection.pricing || {}, brandRefs: selection.fusion?.brandRefs || [],
    taxonomy: taxonomies ? taxonomies.resolve({ id: product.tags?.taxonomy || repo.getProject(selection.projectId)?.params?.taxonomy, category: repo.getProject(selection.projectId)?.category }) : null,
  };
}
