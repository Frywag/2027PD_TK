// 每种后台任务具体做什么。依赖都从 deps 传进来，测试时可以换成假的。
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { mapPool, JobBlocked } from './jobs.mjs';
import { egoErrorCode } from '../providers/ego-adapter.mjs';
import { runPython } from '../providers/python-runner.mjs';
import { downloadImage, shrinkForReference } from '../providers/fetch-image.mjs';
import { SeedreamError } from '../providers/seedream.mjs';
import { tagFromText, visionPrompt, parseVisionTags, mergeTags, needsVision, estimateVisionCost } from '../domain/tagging.mjs';
import { computeLanguage, scoreProduct, TIER } from '../domain/matching.mjs';
import { assignGrid, opportunityCells } from '../domain/grid.mjs';
import { evaluateProduct, funnelSummary } from '../domain/funnel.mjs';
import { normalizeProduct, rankAndFilter } from '../domain/products.mjs';
import { parseBrandProducts, median } from '../domain/brands.mjs';
import { competitorStats, pricingDecision } from '../domain/pricing.mjs';
import { buildDossier, copyPrompt, templateCopy, complianceCheck } from '../domain/copywriting.mjs';
import { unzip } from '../lib/xlsx.mjs';
import { imageInfo } from '../lib/image-info.mjs';

const BLOCKING = new Set(['ECHOTIK_LOGIN_REQUIRED', 'ECHOTIK_CAPTCHA', 'ECHOTIK_QUOTA', 'ECHOTIK_RATE_LIMITED', 'EGO_PROFILE_MISMATCH', 'EGO_PROFILE_UNSUPPORTED', 'USER_CONTROL', 'EGO_MISSING', 'EGO_TIMEOUT', 'ECHOTIK_HEADERS_NOT_CAPTURED']);

/** 浏览器动作出错：滑块/登录/配额/过频等 → 任务停下等人处理（不算失败，可以“继续”）。 */
function rethrowBrowser(error) {
  const code = egoErrorCode(error.message);
  if (BLOCKING.has(code) || /EGO_DISABLED/.test(error.message)) throw new JobBlocked(error.message, code);
  throw error;
}

export function registerHandlers(runner, deps) {
  const { store, repo, config, ego, llm, seedream, paths, notify = () => {} } = deps;
  const spaceFor = (job) => {
    const user = job.createdBy ? store.getUserByUsername(job.createdBy) : null;
    return user ? `${config.ego.spacePrefix}u-${user.slug}-echotik` : `${config.ego.spacePrefix}-echotik`;
  };

  // ---------- 视觉打标（品牌商品和 TK 商品共用） ----------
  const cacheKey = (url) => `vtag:${createHash('sha1').update(String(url)).digest('hex')}`;
  async function visionTag(imageUrl, title, signal) {
    const cached = store.getSetting(cacheKey(imageUrl), null);
    if (cached) return { ...cached, cached: true };
    const ask = (url) => llm.chat([{ role: 'user', content: [{ type: 'image_url', image_url: { url, detail: 'low' } }, { type: 'text', text: visionPrompt({ title }) }] }], { vision: true, json: true, maxTokens: 700, signal });
    let reply;
    try { reply = await ask(imageUrl); } catch (error) {
      // 大模型取不到外链图（防盗链）时，服务端下载后用 Data URL 再问一次
      if (/HTTP 4\d\d/.test(error.message) && /^https?:/.test(imageUrl)) {
        const { buffer, info } = await downloadImage(imageUrl);
        const small = await shrinkForReference(buffer);
        reply = await ask(`data:${imageInfo(small.buffer)?.mime || info.mime};base64,${small.buffer.toString('base64')}`);
      } else throw error;
    }
    const parsed = parseVisionTags(reply.json);
    if (Object.keys(parsed.axes).length) store.setSetting(cacheKey(imageUrl), parsed);
    return { ...parsed, usage: reply.usage };
  }

  async function tagItems(ctx, items, { getImage, getTitle, getDescription = () => '', getTags, saveTags, limitVision = 200, force = false, label }) {
    const textOnly = [];
    const toVision = [];
    for (const item of items) {
      const prev = getTags(item) || {};
      if (prev.axes && Object.values(prev.axes).some((a) => a.source === 'imported') && !force) continue;
      const text = tagFromText(getTitle(item), getDescription(item));
      const merged = mergeTags(text, null, prev);
      if (needsVision(merged, { force }) && getImage(item) && llm.visionConfigured) toVision.push({ item, text, prev: merged });
      else textOnly.push({ item, merged });
    }
    for (const { item, merged } of textOnly) saveTags(item, merged, merged.vision ? 'vision' : 'text');
    const picked = toVision.slice(0, limitVision);
    const est = estimateVisionCost(picked.length, { priceIn: config.llm.priceIn, priceOut: config.llm.priceOut });
    ctx.log(`${label}：关键词打标 ${textOnly.length} 款；需要看图 ${toVision.length} 款，本次看 ${picked.length} 款（预计约 ¥${est.yuan}）${llm.visionConfigured ? '' : '；没有配置视觉模型，只做了关键词打标'}`);
    let done = 0;
    let failed = 0;
    let cached = 0;
    await mapPool(picked, config.llm.concurrency, async ({ item, text, prev }) => {
      ctx.checkCancel();
      try {
        const vision = await visionTag(getImage(item), getTitle(item), ctx.signal);
        if (vision.cached) cached += 1;
        saveTags(item, mergeTags(text, vision, prev), 'vision');
      } catch (error) {
        failed += 1;
        ctx.log(`看图失败 ${getTitle(item).slice(0, 40)}：${error.message}`, 'WARN');
        saveTags(item, prev, 'text');
        if (/NOT_CONFIGURED|HTTP 401|HTTP 403/.test(error.message)) throw error;
      }
      done += 1;
      ctx.progress(done, picked.length, `${label}看图 ${done}/${picked.length}`);
    }, { signal: ctx.signal });
    return { textOnly: textOnly.length, vision: picked.length, visionFailed: failed, cached, remaining: toVision.length - picked.length, estimate: est };
  }

  // ---------- 步骤 1 品牌 ----------
  runner.register('brand.import', {
    title: '导入品牌商品', lane: 'local',
    async run(ctx) {
      const { file, text } = ctx.params;
      const content = text || readFileSync(file, 'utf8');
      const rows = parseBrandProducts(content);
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
      const brandIds = ctx.params.brandIds || [];
      const results = {};
      for (const id of brandIds) {
        const brand = repo.getBrand(id);
        if (!brand) continue;
        const items = repo.listBrandProducts(id);
        results[brand.name] = await tagItems(ctx, items, {
          label: brand.name, limitVision: Number(ctx.params.limit ?? 80), force: Boolean(ctx.params.force),
          getImage: (p) => p.imageUrl, getTitle: (p) => p.title, getDescription: (p) => p.description, getTags: (p) => p.tags,
          saveTags: (p, tags, source) => repo.setBrandProductTags(p.id, tags, source),
        });
      }
      return { summary: Object.entries(results).map(([n, r]) => `${n}：看图 ${r.vision}`).join('；') || '没有品牌', results };
    },
  });

  runner.register('brand.language', {
    title: '计算品牌设计语言', lane: 'local',
    async run(ctx) {
      const project = ctx.job.projectId ? repo.getProject(ctx.job.projectId) : null;
      const baseline = project ? repo.listProjectProducts(project.id).map((p) => p.tags).filter((t) => t?.axes) : repo.listAllProducts({ limit: 3000 }).map((p) => p.tags).filter((t) => t?.axes);
      const done = [];
      for (const id of ctx.params.brandIds || []) {
        const brand = repo.getBrand(id);
        if (!brand) continue;
        if (brand.language?.source === 'imported-scored-rows' && !ctx.params.overwriteImported) { ctx.log(`${brand.name} 用的是导入的画像，跳过（勾选“覆盖导入画像”可重算）`); continue; }
        const tags = repo.listBrandProducts(id).map((p) => p.tags).filter((t) => t?.axes && Object.keys(t.axes).length);
        if (tags.length < 10) { ctx.log(`${brand.name} 打过标的商品只有 ${tags.length} 款，样本太少，先打标`, 'WARN'); continue; }
        const language = computeLanguage(tags, { brand: brand.name, baselineTags: baseline });
        repo.setBrandLanguage(id, language);
        done.push(`${brand.name}（${tags.length} 款）`);
        ctx.log(`${brand.name}：签名 DNA ${language.classes.dna.map((i) => i.value).join('、') || '无'}`);
      }
      return { summary: done.length ? `已更新 ${done.join('、')}` : '没有可计算的品牌' };
    },
  });

  // ---------- 步骤 2 Echotik ----------
  runner.register('echotik.collect', {
    title: 'Echotik 商品榜采集', lane: 'browser',
    async run(ctx) {
      const p = { dateRange: 90, perPage: 50, maxPages: 20, chunk: 4, ...ctx.params };
      let page = ctx.result.nextPage || 1;
      let collected = ctx.result.collected || 0;
      let pagesSinceRest = 0;
      const ids = new Set(ctx.result.ids || []);
      const endPage = Number(p.maxPages);
      ctx.progress(page - 1, endPage, `从第 ${page} 页开始`);
      while (page <= endPage) {
        ctx.checkCancel();
        let out;
        try {
          out = await ego.echotikRanking({ taskSpace: spaceFor(ctx.job), background: true, startPage: page, pages: Math.min(p.chunk, endPage - page + 1), paceMs: config.echotik.paceMs, listPath: p.listPath || '/products', query: { dateRange: p.dateRange, perPage: p.perPage, order: p.order, categoryId: p.categoryId, categoryParam: p.categoryParam, keyword: p.keyword, extra: p.extra } });
        } catch (error) { ctx.setResult({ nextPage: page, collected, ids: [...ids] }); rethrowBrowser(error); }
        if (out.fallback === 'dom') {
          ctx.log(`没拿到接口请求头，读了页面表格 ${out.table.rows.length} 行（只有当前页）。请跑 echotik 探针核对页面。`, 'WARN');
          for (const row of out.table.rows) if (row.pid) { repo.upsertProduct({ id: row.pid, title: row.cells.join(' ').slice(0, 200), cover_url: row.cover, url: `${config.echotik.base}/products/${row.pid}`, source: 'echotik-dom' }); ids.add(row.pid); }
          break;
        }
        const pages = out.pages || [];
        let rowsThisCall = 0;
        for (const pg of pages) {
          if (pg.error) { ctx.log(`第 ${pg.page} 页出错：${pg.error}`, 'WARN'); continue; }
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
      return { summary: `采集 ${ids.size} 款（近 ${p.dateRange} 天榜）`, collected: ids.size };
    },
  });

  runner.register('products.filter', {
    title: 'top1000 与动销筛选', lane: 'local',
    async run(ctx) {
      const project = repo.getProject(ctx.job.projectId);
      if (!project) throw new Error('项目不存在');
      const params = { window: 90, topN: 1000, minSales: 1, minSales30d: 1, ...project.params.filter, ...ctx.params.filter };
      const ids = repo.projectCandidateIds(project.id);
      const products = ids.map((id) => repo.getProduct(id)).filter(Boolean);
      const { kept, dropped } = rankAndFilter(products, params);
      repo.setProjectProducts(project.id, kept, dropped);
      const fallback = kept.filter((k) => k.fallback).length;
      if (fallback) ctx.log(`${fallback} 款没有近 ${params.window} 天销量，按近 30 天排序（Echotik 导出表只有 30 天/累计口径）`, 'WARN');
      repo.setStepState(project.id, 'echotik', { filter: params, kept: kept.length, dropped: dropped.length });
      return { summary: `候选 ${products.length} 款 → 保留 top ${kept.length}，筛掉 ${dropped.length}`, kept: kept.length, dropped: dropped.length };
    },
  });

  runner.register('products.tag', {
    title: 'TK 商品打标', lane: 'llm',
    async run(ctx) {
      const items = repo.listProjectProducts(ctx.job.projectId);
      const r = await tagItems(ctx, items, {
        label: 'TK 商品', limitVision: Number(ctx.params.limit ?? 300), force: Boolean(ctx.params.force),
        getImage: (p) => p.cover_url || p.images?.[0], getTitle: (p) => p.title, getTags: (p) => p.tags,
        saveTags: (p, tags, source) => repo.setProductTags(p.id, tags, source),
      });
      return { summary: `关键词 ${r.textOnly} 款，看图 ${r.vision} 款${r.remaining ? `，还有 ${r.remaining} 款待看图` : ''}`, ...r };
    },
  });

  // ---------- 步骤 3 格子 ----------
  runner.register('grid.assign', {
    title: '人群 × 场景归格', lane: 'local',
    async run(ctx) {
      const items = repo.listProjectProducts(ctx.job.projectId);
      let n = 0;
      for (const p of items) {
        const manual = p.grid?.manual;
        const grid = assignGrid(p);
        repo.setProductGrid(p.id, manual ? { ...grid, ...manual, manual } : grid);
        n += 1;
        if (n % 100 === 0) ctx.progress(n, items.length, `已归格 ${n}`);
      }
      updateOpportunities(ctx.job.projectId);
      return { summary: `归格 ${n} 款` };
    },
  });

  function updateOpportunities(projectId) {
    const project = repo.getProject(projectId);
    const items = repo.listProjectProducts(projectId);
    const matches = repo.listMatches(projectId);
    const langBy = new Map();
    for (const m of matches) if (m.tier === TIER.A || m.tier === TIER.B) langBy.set(m.productId, true);
    const potential = new Set(repo.listFunnel(projectId).filter((f) => ['稳妥款', '可做款', '待供应链审查', '保留'].includes(f.destination)).map((f) => f.productId));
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
          const res = evaluateProduct({ product: p, tags: p.tags, grid: p.grid, match: m, brand: { name: brand.name, medianPrice: brand.medianPrice }, manual: manualMap[p.id] || {}, monthly: p.monthly, reviews: p.reviewStats }, project.params.funnel || {});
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
    const url = product.cover_url || product.images?.[0];
    if (!url) throw new Error('这款没有主图');
    const { buffer } = await downloadImage(url);
    const small = await shrinkForReference(buffer);
    // Echotik 以图搜款上传上限约 2MB
    return { base64: small.buffer.toString('base64'), mime: imageInfo(small.buffer)?.mime || 'image/jpeg', bytes: small.buffer.length };
  }

  runner.register('competitors.collect', {
    title: '以图搜款补竞品', lane: 'browser',
    async run(ctx) {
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
      }
      return { summary: `补了 ${done.size} 款的竞品` };
    },
  });

  runner.register('competitors.python', {
    title: 'Echotik 三步定价（Python skill）', lane: 'python',
    async run(ctx) {
      const sel = repo.getSelection(ctx.params.selectionId);
      if (!sel) throw new Error('打样名单里没有这款');
      const dir = await ensureSkill('echotik-pricing-workflow_20261127_fixed(Echotik的采集skill）', 'echotik-pricing-workflow', join(config.repoDataDir, '5将选出的产品补充一轮竞品数据', 'echotik-pricing-workflow_20261127_fixed(Echotik的采集skill）.zip'));
      const work = join(paths.data, 'pricing-runs', `${sel.styleCode}_${ctx.job.id}`);
      mkdirSync(work, { recursive: true });
      const product = repo.getProduct(sel.productId);
      const image = join(work, 'target.jpg');
      const { buffer } = await downloadImage(ctx.params.imageUrl || product.cover_url);
      writeFileSync(image, buffer);
      const configPath = join(work, 'form_config.json');
      const stylePath = join(work, 'style_tags.json');
      const paidPath = join(work, 'paid_ids.json');
      writeFileSync(configPath, JSON.stringify(ctx.params.formConfig || { hard_exclude: [], form_rules: [], brand_kw: [], target_name_kw: [] }, null, 2));
      writeFileSync(stylePath, JSON.stringify(ctx.params.styleTags || { style_signature: {}, keywords_en: [], keywords_cn: [], must_have: [] }, null, 2));
      writeFileSync(paidPath, JSON.stringify(ctx.params.paidIds || [], null, 2));
      const args = ['--image', image, '--config', configPath, '--style-tags', stylePath, '--workdir', work, '--product', sel.styleCode, '--py', config.python.bin, ...(ctx.params.paidIds?.length ? ['--paid-ids', paidPath] : ['--no-paid-ok'])];
      ctx.log('需要 Mac 上开着带远程调试端口的 Edge/Chrome（127.0.0.1:9222）并已登录 Echotik，见 docs/真机核对清单.md');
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
        const videos = Array.isArray(media?.videos?.data) ? media.videos.data : [];
        const pageImages = media?.page?.images || [];
        if (media?.trend?.monthly && Object.keys(media.trend.monthly).length) repo.mergeProductEnrichment(product.id, { monthly: media.trend.monthly });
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
        let k = repo.listAssets(id).filter((a) => a.kind === 'tk_image').length;
        for (const url of urls) {
          const existing = repo.listAssets(id).find((a) => a.kind === 'tk_image' && a.url === url && a.localPath);
          if (existing) continue;
          try {
            const { buffer, info } = await downloadImage(url);
            k += 1;
            const file = `${sel.styleCode}_${product.id}_ref_${k}.${info.format === 'jpeg' ? 'jpg' : info.format}`;
            writeFileSync(join(dir, file), buffer);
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
          else if (asset?.url) buffer = (await downloadImage(asset.url)).buffer;
        } else if (ref.generationId) {
          const g = repo.getGeneration(ref.generationId);
          if (g?.outputPath) buffer = readFileSync(g.outputPath);
        } else if (ref.upload) buffer = readFileSync(join(paths.uploads, basename(ref.upload)));
        else if (ref.url) buffer = (await downloadImage(ref.url)).buffer;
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
        const context = selectionContext(repo, id);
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
    if (!existsSync(zipPath)) throw new Error(`找不到 skill 压缩包：${zipPath}（仓库里的 Git LFS 文件要先 git lfs pull）`);
    const files = unzip(readFileSync(zipPath));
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
export function selectionContext(repo, selectionId) {
  const selection = repo.getSelection(selectionId);
  if (!selection) return null;
  const product = repo.getProduct(selection.productId) || {};
  const brand = selection.brandId ? repo.getBrand(selection.brandId) : null;
  const match = selection.brandId ? repo.listMatches(selection.projectId, { brandId: selection.brandId, productId: selection.productId })[0] || {} : {};
  const funnel = selection.brandId ? repo.getFunnel(selection.projectId, selection.brandId, selection.productId) || {} : {};
  return {
    selection, product, tags: product.tags || {}, grid: product.grid || {}, match, funnel,
    brand: brand ? { id: brand.id, name: brand.name, medianPrice: brand.medianPrice, url: brand.url, language: brand.language } : {},
    pricing: selection.pricing || {}, brandRefs: selection.fusion?.brandRefs || [],
  };
}
