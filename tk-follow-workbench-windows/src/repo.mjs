// 业务表的读写（项目、品牌、商品、匹配、漏斗、打样名单、素材、生图）。
import { newId, nowIso, parseJson, toJson } from './store.mjs';
import { itemCoverage, metricInteger, DETAIL_DATASETS, REVIEW_PAGE_SIZE } from './providers/echotik-detail.mjs';
import { parseNumber, parseDate } from './domain/products.mjs';
import { reviewStats } from './domain/reviews.mjs';

const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

export const parseProject = (r) => r && ({
  id: r.id, name: r.name, category: r.category, notes: r.notes, brandIds: parseJson(r.brand_ids_json, []), params: parseJson(r.params_json, {}),
  stepState: parseJson(r.step_state_json, {}), status: r.status, createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at,
});
export const parseBrand = (r) => r && ({
  id: r.id, name: r.name, url: r.url, medianPrice: r.median_price, priceMin: r.price_min, priceMax: r.price_max, audience: r.audience, tier: r.tier,
  status: r.status, source: r.source, notes: r.notes, language: parseJson(r.language_json, {}), languageUpdatedAt: r.language_updated_at,
  meta: parseJson(r.meta_json, {}), createdAt: r.created_at, updatedAt: r.updated_at,
});
export const parseBrandProduct = (r) => r && ({
  id: r.id, brandId: r.brand_id, externalId: r.external_id, title: r.title, url: r.url, price: r.price, currency: r.currency, category: r.category,
  imageUrl: r.image_url, images: parseJson(r.images_json, []), description: r.description, tags: parseJson(r.tags_json, {}), tagSource: r.tag_source, taggedAt: r.tagged_at,
  firstSeenAt: r.first_seen_at || '', lastSeenAt: r.last_seen_at || '', goneAt: r.gone_at || '', available: r.available == null ? null : Boolean(r.available),
  regularPrice: r.regular_price ?? null, compareAt: r.compare_at ?? null, rank: r.rank ?? null, sizes: parseJson(r.sizes_json, []),
});
export const parseProduct = (r) => r && ({
  id: r.id, title: r.title, cn_name: r.cn_name, shop: r.shop, shop_id: r.shop_id, category: r.category, categories: r.categories,
  price: r.price, price_min: r.price_min, price_max: r.price_max, sales_7d: r.sales_7d, sales_30d: r.sales_30d, sales_90d: r.sales_90d, sales_total: r.sales_total,
  gmv_7d: r.gmv_7d, gmv_30d: r.gmv_30d, gmv_90d: r.gmv_90d, gmv_total: r.gmv_total, creators: r.creators, videos: r.videos, lives: r.lives,
  rating: r.rating, reviews: r.reviews, commission: r.commission, listed_at: r.listed_at, cover_url: r.cover_url, cover_file: r.cover_file || '', images: parseJson(r.images_json, []),
  url: r.url, region: r.region, seller_type: r.seller_type, tags: parseJson(r.tags_json, {}), tagSource: r.tag_source, taggedAt: r.tagged_at,
  grid: parseJson(r.grid_json, {}), monthly: parseJson(r.monthly_json, {}), reviewStats: parseJson(r.reviews_json, {}), media: parseJson(r.media_json, {}),
  detail: parseJson(r.detail_json, {}), source: r.source, collectedAt: r.collected_at, updatedAt: r.updated_at,
});
export const parseLead = (r) => r && ({
  id: r.id, key: r.domain_key, name: r.name, url: r.url, source: r.source, status: r.status, brandId: r.brand_id, info: parseJson(r.info_json, {}),
  checkedAt: r.checked_at, createdAt: r.created_at, updatedAt: r.updated_at,
});
const parseCoverage = (r) => r && ({
  productId: r.product_id, dataset: r.dataset, dateStart: r.date_start, dateEnd: r.date_end, status: r.status, expected: r.expected,
  collected: r.collected, lastError: r.last_error || '', sortEvidence: r.sort_evidence || '', checkedAt: r.checked_at,
});
// 概览里随区间变化的指标：每次都覆盖；其余（价格区间、运费、佣金……）有新值才覆盖（工具包 product_details 的 coalesce 规则）
const PERIOD_FIELDS = ['date', 'sales', 'gmv', 'creators', 'videos', 'lives'];
const BLOCKED_AUTH = ['ECHOTIK_LOGIN_REQUIRED', 'ECHOTIK_CAPTCHA'];
const countOf = (s) => metricInteger(s) ?? parseNumber(s);
export const parseSelection = (r) => r && ({
  id: r.id, projectId: r.project_id, productId: r.product_id, brandId: r.brand_id, status: r.status, styleCode: r.style_code,
  pricing: parseJson(r.pricing_json, {}), competitors: parseJson(r.competitors_json, {}), copy: parseJson(r.copy_json, {}), fusion: parseJson(r.fusion_json, {}),
  supply: parseJson(r.supply_json, {}), notes: r.notes, owner: r.owner, createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at,
});
export const parseAsset = (r) => r && ({
  id: r.id, selectionId: r.selection_id, productId: r.product_id, kind: r.kind, url: r.url, localPath: r.local_path, source: r.source, label: r.label,
  meta: parseJson(r.meta_json, {}), createdBy: r.created_by, createdAt: r.created_at,
});
export const parseGeneration = (r) => r && ({
  id: r.id, projectId: r.project_id, selectionId: r.selection_id, kind: r.kind, prompt: r.prompt, model: r.model, size: r.size, quality: r.quality, ratio: r.ratio,
  refs: parseJson(r.refs_json, []), status: r.status, requestId: r.request_id, usage: parseJson(r.usage_json, {}), outputPath: r.output_path, metadataPath: r.metadata_path,
  width: r.width, height: r.height, errorCode: r.error_code, error: r.error, isFinal: Boolean(r.is_final), parentId: r.parent_id, jobId: r.job_id,
  createdBy: r.created_by, createdAt: r.created_at, finishedAt: r.finished_at,
});

export function createRepo(store) {
  const { db } = store;
  const touch = (kind, payload) => store.notify({ kind, ...payload });

  const repo = {
    // ---------- 项目 ----------
    listProjects: () => db.prepare('SELECT * FROM projects ORDER BY created_at DESC').all().map(parseProject),
    getProject: (id) => parseProject(db.prepare('SELECT * FROM projects WHERE id=?').get(id)),
    createProject({ name, category = '', notes = '', brandIds = [], params = {}, createdBy = '' }) {
      if (!String(name || '').trim()) throw new Error('项目名不能为空');
      const id = newId('p_');
      const t = nowIso();
      db.prepare('INSERT INTO projects(id,name,category,notes,brand_ids_json,params_json,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(id, String(name).trim(), category, notes, toJson(brandIds), toJson(params), createdBy, t, t);
      touch('project', { id });
      return repo.getProject(id);
    },
    updateProject(id, patch = {}) {
      const p = repo.getProject(id);
      if (!p) return null;
      const next = { ...p, ...patch, params: patch.params ? { ...p.params, ...patch.params } : p.params, stepState: patch.stepState ? { ...p.stepState, ...patch.stepState } : p.stepState };
      db.prepare('UPDATE projects SET name=?,category=?,notes=?,brand_ids_json=?,params_json=?,step_state_json=?,status=?,updated_at=? WHERE id=?')
        .run(next.name, next.category, next.notes, toJson(next.brandIds), toJson(next.params), toJson(next.stepState), next.status, nowIso(), id);
      touch('project', { id, projectId: id });
      return repo.getProject(id);
    },
    setStepState(projectId, step, state) {
      const p = repo.getProject(projectId);
      if (!p) return null;
      return repo.updateProject(projectId, { stepState: { [step]: { ...(p.stepState[step] || {}), ...state, updatedAt: nowIso() } } });
    },

    // ---------- 品牌 ----------
    listBrands: () => db.prepare('SELECT * FROM brands ORDER BY median_price DESC NULLS LAST, name').all().map(parseBrand),
    getBrand: (id) => parseBrand(db.prepare('SELECT * FROM brands WHERE id=?').get(id)),
    getBrandByName: (name) => parseBrand(db.prepare('SELECT * FROM brands WHERE lower(name)=lower(?)').get(String(name || '').trim())),
    upsertBrand(input = {}) {
      const existing = input.id ? repo.getBrand(input.id) : repo.getBrandByName(input.name);
      const t = nowIso();
      if (existing) {
        const n = { ...existing, ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) };
        db.prepare('UPDATE brands SET name=?,url=?,median_price=?,price_min=?,price_max=?,audience=?,tier=?,status=?,source=?,notes=?,meta_json=?,updated_at=? WHERE id=?')
          .run(n.name, n.url || '', num(n.medianPrice), num(n.priceMin), num(n.priceMax), n.audience || '', n.tier || '', n.status || 'candidate', n.source || '', n.notes || '', toJson(n.meta || {}), t, existing.id);
        touch('brand', { id: existing.id });
        return repo.getBrand(existing.id);
      }
      if (!String(input.name || '').trim()) throw new Error('品牌名不能为空');
      const id = newId('b_');
      db.prepare('INSERT INTO brands(id,name,url,median_price,price_min,price_max,audience,tier,status,source,notes,meta_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(id, String(input.name).trim(), input.url || '', num(input.medianPrice), num(input.priceMin), num(input.priceMax), input.audience || '', input.tier || '', input.status || 'candidate', input.source || '', input.notes || '', toJson(input.meta || {}), t, t);
      touch('brand', { id });
      return repo.getBrand(id);
    },
    setBrandLanguage(id, language) {
      db.prepare('UPDATE brands SET language_json=?, language_updated_at=?, updated_at=? WHERE id=?').run(toJson(language), nowIso(), nowIso(), id);
      touch('brand', { id });
      return repo.getBrand(id);
    },
    deleteBrand(id) {
      for (const t of ['brand_products', 'brand_runs', 'brand_snapshots', 'brand_events']) db.prepare(`DELETE FROM ${t} WHERE brand_id=?`).run(id);
      db.prepare('DELETE FROM brands WHERE id=?').run(id);
    },
    brandStats: () => Object.fromEntries(db.prepare("SELECT brand_id, COUNT(*) n, SUM(CASE WHEN tagged_at<>'' THEN 1 ELSE 0 END) tagged, SUM(CASE WHEN image_url<>'' THEN 1 ELSE 0 END) withImage, SUM(CASE WHEN last_seen_at<>'' AND gone_at='' THEN 1 ELSE 0 END) live, SUM(CASE WHEN last_seen_at<>'' AND gone_at='' AND available=1 THEN 1 ELSE 0 END) inStock FROM brand_products GROUP BY brand_id").all()
      .map((r) => [r.brand_id, { products: r.n, tagged: r.tagged, withImage: r.withImage, live: r.live || 0, inStock: r.inStock || 0 }])),

    // ---------- 品牌商品 ----------
    upsertBrandProduct(brandId, p) {
      const existing = db.prepare('SELECT id FROM brand_products WHERE brand_id=? AND external_id=?').get(brandId, p.externalId);
      if (existing) {
        db.prepare('UPDATE brand_products SET title=?,url=?,price=?,currency=?,category=?,image_url=?,images_json=?,description=?,raw_json=? WHERE id=?')
          .run(p.title, p.url || '', num(p.price), p.currency || 'USD', p.category || '', p.imageUrl || '', toJson(p.images || []), p.description || '', toJson(p.raw || {}), existing.id);
        return existing.id;
      }
      const id = newId('bp_');
      db.prepare('INSERT INTO brand_products(id,brand_id,external_id,title,url,price,currency,category,image_url,images_json,description,raw_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(id, brandId, p.externalId, p.title, p.url || '', num(p.price), p.currency || 'USD', p.category || '', p.imageUrl || '', toJson(p.images || []), p.description || '', toJson(p.raw || {}), nowIso());
      return id;
    },
    listBrandProducts(brandId, { limit = 5000, offset = 0, untaggedOnly = false } = {}) {
      return db.prepare(`SELECT * FROM brand_products WHERE brand_id=? ${untaggedOnly ? "AND tagged_at=''" : ''} ORDER BY created_at LIMIT ? OFFSET ?`).all(brandId, limit, offset).map(parseBrandProduct);
    },
    setBrandProductTags(id, tags, source) {
      db.prepare('UPDATE brand_products SET tags_json=?, tag_source=?, tagged_at=? WHERE id=?').run(toJson(tags), source, nowIso(), id);
    },
    brandPrices: (brandId) => db.prepare('SELECT price FROM brand_products WHERE brand_id=? AND price IS NOT NULL').all(brandId).map((r) => r.price),

    // ---------- 品牌官网采集与监控 ----------
    /** 官网采到的一款：有就更新（打过的标签不动），没有就新建；记下最近一次看到、有货、正价、尺码、名次。 */
    saveCatalogItem(brandId, item, { at, rank = null } = {}) {
      const id = repo.upsertBrandProduct(brandId, item);
      db.prepare(`UPDATE brand_products SET first_seen_at=CASE WHEN first_seen_at='' THEN ? ELSE first_seen_at END, last_seen_at=?, gone_at='',
        available=?, regular_price=?, compare_at=?, rank=?, sizes_json=? WHERE id=?`)
        .run(at, at, item.available ? 1 : 0, num(item.regularPrice), num(item.compareAt), rank, toJson(item.sizes || []), id);
      return id;
    },
    /** 这次没看到、之前采集器看到过的款记为下架（P5 导入、从没被采集器看到过的不动）。返回下架的 externalId。 */
    markCatalogGone(brandId, seenIds, at) {
      const seen = new Set(seenIds);
      const rows = db.prepare("SELECT id, external_id FROM brand_products WHERE brand_id=? AND last_seen_at<>'' AND gone_at=''").all(brandId).filter((r) => !seen.has(r.external_id));
      const stmt = db.prepare('UPDATE brand_products SET gone_at=?, available=0 WHERE id=?');
      for (const r of rows) stmt.run(at, r.id);
      return rows.map((r) => r.external_id);
    },
    /** 第一次采到官网后：导入（P5 / CSV）而官网上已经没有的款记为下架，满一年后不再算进设计语言。返回款数。 */
    retireImported(brandId, seenIds, at) {
      const seen = new Set(seenIds);
      const rows = db.prepare("SELECT id, external_id FROM brand_products WHERE brand_id=? AND last_seen_at='' AND gone_at=''").all(brandId).filter((r) => !seen.has(r.external_id));
      const stmt = db.prepare('UPDATE brand_products SET gone_at=?, available=0 WHERE id=?');
      for (const r of rows) stmt.run(at, r.id);
      return rows.length;
    },
    startBrandRun(brandId, { jobId = '', method = '' } = {}) {
      const id = newId('br_');
      db.prepare('INSERT INTO brand_runs(id,brand_id,job_id,method,status,started_at) VALUES(?,?,?,?,?,?)').run(id, brandId, jobId, method, 'running', nowIso());
      return id;
    },
    finishBrandRun(id, { status, products = 0, available = 0, counts = {}, note = '' }) {
      db.prepare('UPDATE brand_runs SET status=?, products=?, available=?, counts_json=?, note=?, finished_at=? WHERE id=?').run(status, products, available, toJson(counts), note, nowIso(), id);
    },
    listBrandRuns({ brandId = '', limit = 50 } = {}) {
      return db.prepare(`SELECT * FROM brand_runs ${brandId ? 'WHERE brand_id=?' : ''} ORDER BY started_at DESC LIMIT ?`).all(...(brandId ? [brandId, limit] : [limit]))
        .map((r) => ({ id: r.id, brandId: r.brand_id, jobId: r.job_id, method: r.method, status: r.status, products: r.products, available: r.available, counts: parseJson(r.counts_json, {}), note: r.note, startedAt: r.started_at, finishedAt: r.finished_at }));
    },
    /** 最近一次成功采集的快照：Map(externalId → { price, compareAt, available, sizes, rank })。 */
    lastBrandSnapshot(brandId) {
      const run = db.prepare("SELECT run_id FROM brand_snapshots WHERE brand_id=? ORDER BY taken_at DESC LIMIT 1").get(brandId);
      if (!run) return new Map();
      return new Map(db.prepare('SELECT * FROM brand_snapshots WHERE run_id=?').all(run.run_id)
        .map((r) => [r.external_id, { externalId: r.external_id, price: r.price, compareAt: r.compare_at, available: Boolean(r.available), sizes: parseJson(r.sizes_json, {}), rank: r.rank }]));
    },
    saveBrandSnapshot(brandId, runId, snaps, at) {
      const stmt = db.prepare('INSERT OR REPLACE INTO brand_snapshots(brand_id,run_id,external_id,price,compare_at,available,sizes_json,rank,taken_at) VALUES(?,?,?,?,?,?,?,?,?)');
      for (const s of snaps) stmt.run(brandId, runId, s.externalId, num(s.price), num(s.compareAt), s.available ? 1 : 0, toJson(s.sizes || {}), s.rank ?? null, at);
    },
    /** 快照只留最近 keepDays 天（每天一次、几百款一个品牌，一年也就百万行；默认留半年）。 */
    pruneBrandSnapshots(keepDays = 180) {
      const cut = new Date(Date.now() - keepDays * 86_400_000).toISOString();
      db.prepare('DELETE FROM brand_snapshots WHERE taken_at < ?').run(cut);
    },
    addBrandEvents(brandId, runId, events, at) {
      const stmt = db.prepare('INSERT INTO brand_events(brand_id,run_id,external_id,kind,detail_json,at) VALUES(?,?,?,?,?,?)');
      for (const e of events) stmt.run(brandId, runId, e.externalId, e.kind, toJson(e.detail || {}), at);
    },
    /** 变化动态（带款名、链接、主图）：since = ISO 时间，kinds = 只看哪几种。 */
    listBrandEvents({ brandId = '', since = '', kinds = [], limit = 300 } = {}) {
      const where = ['1=1'];
      const args = [];
      if (brandId) { where.push('e.brand_id=?'); args.push(brandId); }
      if (since) { where.push('e.at>=?'); args.push(since); }
      if (kinds.length) { where.push(`e.kind IN (${kinds.map(() => '?').join(',')})`); args.push(...kinds); }
      return db.prepare(`SELECT e.*, p.title, p.url, p.image_url, p.price AS cur_price, p.rank, b.name AS brand_name FROM brand_events e
        LEFT JOIN brand_products p ON p.brand_id=e.brand_id AND p.external_id=e.external_id LEFT JOIN brands b ON b.id=e.brand_id
        WHERE ${where.join(' AND ')} ORDER BY e.at DESC, e.id DESC LIMIT ?`).all(...args, limit)
        .map((r) => ({ id: r.id, brandId: r.brand_id, brandName: r.brand_name || '', externalId: r.external_id, kind: r.kind, detail: parseJson(r.detail_json, {}), at: r.at, title: r.title || '', url: r.url || '', imageUrl: r.image_url || '', price: r.cur_price, rank: r.rank }));
    },

    // ---------- 找新品牌（候选） ----------
    listLeads: () => db.prepare('SELECT * FROM brand_leads ORDER BY updated_at DESC').all().map(parseLead),
    getLead: (id) => parseLead(db.prepare('SELECT * FROM brand_leads WHERE id=?').get(id)),
    getLeadByKey: (key) => parseLead(db.prepare('SELECT * FROM brand_leads WHERE domain_key=?').get(key)),
    /** 按域名合并：info 浅合并（新的盖旧的），来源记最早的（候选池 > 大模型 > 粘贴都行，只是说明）。 */
    upsertLead({ key, name, url, source = '', info = {}, checkedAt } = {}) {
      const t = nowIso();
      const existing = repo.getLeadByKey(key);
      if (existing) {
        const merged = { ...existing.info, ...Object.fromEntries(Object.entries(info).filter(([, v]) => v !== undefined)) };
        db.prepare('UPDATE brand_leads SET name=?, url=?, source=?, info_json=?, checked_at=?, updated_at=? WHERE id=?')
          .run(name || existing.name, url || existing.url, existing.source || source, toJson(merged), checkedAt ?? existing.checkedAt, t, existing.id);
        return repo.getLead(existing.id);
      }
      const id = newId('bl_');
      db.prepare('INSERT INTO brand_leads(id,domain_key,name,url,source,info_json,checked_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(id, key, name || key, url || `https://${key}`, source, toJson(info), checkedAt || '', t, t);
      return repo.getLead(id);
    },
    setLeadStatus(id, status, { brandId } = {}) {
      db.prepare('UPDATE brand_leads SET status=?, brand_id=COALESCE(?, brand_id), updated_at=? WHERE id=?').run(status, brandId ?? null, nowIso(), id);
      return repo.getLead(id);
    },
    deleteLead: (id) => db.prepare('DELETE FROM brand_leads WHERE id=?').run(id),

    // ---------- TK 商品 ----------
    upsertProduct(p, { keepTags = true } = {}) {
      const t = nowIso();
      const existing = db.prepare('SELECT id FROM tk_products WHERE id=?').get(p.id);
      const fields = ['title', 'cn_name', 'shop', 'shop_id', 'category', 'categories', 'price', 'price_min', 'price_max', 'sales_7d', 'sales_30d', 'sales_90d', 'sales_total', 'gmv_7d', 'gmv_30d', 'gmv_90d', 'gmv_total', 'creators', 'videos', 'lives', 'rating', 'reviews', 'commission', 'listed_at', 'cover_url', 'url', 'region', 'seller_type', 'source'];
      if (existing) {
        // 只覆盖有值的字段：后一次导入缺的列不会把前一次的数据清空
        const sets = []; const args = [];
        for (const f of fields) {
          const v = p[f];
          if (v == null || v === '') continue;
          sets.push(`${f}=?`); args.push(typeof v === 'number' ? v : String(v));
        }
        if (p.images?.length) { sets.push('images_json=?'); args.push(toJson(p.images)); }
        if (p.raw) { sets.push('raw_json=?'); args.push(toJson(p.raw)); }
        sets.push('updated_at=?'); args.push(t);
        db.prepare(`UPDATE tk_products SET ${sets.join(',')} WHERE id=?`).run(...args, p.id);
      } else {
        db.prepare(`INSERT INTO tk_products(id,${fields.join(',')},images_json,raw_json,collected_at,updated_at) VALUES(?,${fields.map(() => '?').join(',')},?,?,?,?)`)
          .run(p.id, ...fields.map((f) => (p[f] == null ? (['price', 'price_min', 'price_max', 'sales_7d', 'sales_30d', 'sales_90d', 'sales_total', 'gmv_7d', 'gmv_30d', 'gmv_90d', 'gmv_total', 'creators', 'videos', 'lives', 'rating', 'reviews'].includes(f) ? null : '') : p[f])), toJson(p.images || []), toJson(p.raw || {}), t, t);
      }
      if (!keepTags && p.tags) repo.setProductTags(p.id, p.tags, 'imported');
      return p.id;
    },
    getProduct: (id) => parseProduct(db.prepare('SELECT * FROM tk_products WHERE id=?').get(id)),
    setProductTags(id, tags, source) { db.prepare('UPDATE tk_products SET tags_json=?, tag_source=?, tagged_at=?, updated_at=? WHERE id=?').run(toJson(tags), source, nowIso(), nowIso(), id); },
    setProductCover(id, file) { db.prepare('UPDATE tk_products SET cover_file=?, updated_at=? WHERE id=?').run(file, nowIso(), id); },
    setProductCoverSource(id, { file, url }) { db.prepare('UPDATE tk_products SET cover_file=?, cover_url=?, updated_at=? WHERE id=?').run(file, url, nowIso(), id); },
    setProductGrid(id, grid) { db.prepare('UPDATE tk_products SET grid_json=?, updated_at=? WHERE id=?').run(toJson(grid), nowIso(), id); },
    mergeProductEnrichment(id, { monthly, reviews, media } = {}) {
      const p = repo.getProduct(id);
      if (!p) return;
      if (monthly && Object.keys(monthly).length) db.prepare('UPDATE tk_products SET monthly_json=? WHERE id=?').run(toJson({ ...p.monthly, ...monthly }), id);
      if (reviews && Object.keys(reviews).length) db.prepare('UPDATE tk_products SET reviews_json=? WHERE id=?').run(toJson({ ...p.reviewStats, ...reviews }), id);
      if (media && Object.keys(media).length) db.prepare('UPDATE tk_products SET media_json=? WHERE id=?').run(toJson({ ...p.media, ...media }), id);
    },
    countProducts: () => db.prepare('SELECT COUNT(*) n FROM tk_products').get().n,
    listAllProducts: ({ limit = 100000 } = {}) => db.prepare('SELECT * FROM tk_products ORDER BY sales_30d DESC NULLS LAST LIMIT ?').all(limit).map(parseProduct),

    // ---------- 项目里的商品（top1000） ----------
    setProjectProducts(projectId, kept, dropped = []) {
      store.transaction(() => {
        // 官方导出表的顺序（list_rank）重新筛选时要留着
        const listRanks = new Map(db.prepare('SELECT product_id, list_rank FROM project_products WHERE project_id=? AND list_rank IS NOT NULL').all(projectId).map((r) => [r.product_id, r.list_rank]));
        db.prepare('DELETE FROM project_products WHERE project_id=?').run(projectId);
        const ins = db.prepare('INSERT INTO project_products(project_id,product_id,rank,included,filter_reason,added_at,list_rank) VALUES(?,?,?,?,?,?,?)');
        const t = nowIso();
        for (const k of kept) ins.run(projectId, k.product.id, k.rank, 1, k.fallback ? '缺近 90 天销量，按近 30 天排' : '', t, listRanks.get(k.product.id) ?? null);
        for (const d of dropped) ins.run(projectId, d.product.id, null, 0, d.reason, t, listRanks.get(d.product.id) ?? null);
      });
      touch('project', { id: projectId, projectId });
    },
    /** 采集/导入进来的候选商品先挂到项目上（未筛选），筛选时统一重算。 */
    addProjectCandidates(projectId, ids = []) {
      const ins = db.prepare("INSERT OR IGNORE INTO project_products(project_id,product_id,rank,included,filter_reason,added_at) VALUES(?,?,NULL,0,'待筛选',?)");
      const t = nowIso();
      store.transaction(() => { for (const id of ids) ins.run(projectId, id, t); });
      touch('project', { id: projectId, projectId });
    },
    projectCandidateIds: (projectId) => db.prepare('SELECT product_id FROM project_products WHERE project_id=?').all(projectId).map((r) => r.product_id),
    listProjectProducts(projectId, { included = true, limit = 5000, offset = 0 } = {}) {
      return db.prepare(`SELECT p.*, pp.rank pp_rank, pp.included pp_included, pp.filter_reason pp_reason, pp.list_rank pp_list_rank FROM project_products pp JOIN tk_products p ON p.id=pp.product_id
        WHERE pp.project_id=? ${included === null ? '' : 'AND pp.included=?'} ORDER BY pp.rank IS NULL, pp.rank, pp.list_rank IS NULL, pp.list_rank LIMIT ? OFFSET ?`)
        .all(...[projectId, ...(included === null ? [] : [included ? 1 : 0]), limit, offset])
        .map((r) => ({ ...parseProduct(r), rank: r.pp_rank, listRank: r.pp_list_rank, included: Boolean(r.pp_included), filterReason: r.pp_reason }));
    },
    /** 候选商品和它们在官方导出表里的顺序（没有就是 null）。 */
    projectCandidates: (projectId) => db.prepare('SELECT product_id, list_rank FROM project_products WHERE project_id=?').all(projectId).map((r) => ({ id: r.product_id, listRank: r.list_rank })),
    /** 导入官方导出表：记下文件顺序（同一项目里上一份导出表的顺序清掉，以新表为准）。 */
    setCandidateListRanks(projectId, entries = []) {
      const t = nowIso();
      const up = db.prepare("INSERT INTO project_products(project_id,product_id,rank,included,filter_reason,added_at,list_rank) VALUES(?,?,NULL,0,'待筛选',?,?) ON CONFLICT(project_id,product_id) DO UPDATE SET list_rank=excluded.list_rank");
      store.transaction(() => {
        db.prepare('UPDATE project_products SET list_rank=NULL WHERE project_id=?').run(projectId);
        for (const [id, rank] of entries) up.run(projectId, id, t, rank);
      });
      touch('project', { id: projectId, projectId });
    },
    countProjectProducts(projectId) {
      const r = db.prepare("SELECT SUM(included) kept, SUM(1-included) dropped, SUM(CASE WHEN included=1 AND p.tagged_at<>'' THEN 1 ELSE 0 END) tagged, SUM(CASE WHEN included=1 AND p.grid_json<>'{}' THEN 1 ELSE 0 END) gridded, SUM(CASE WHEN p.cover_file<>'' THEN 1 ELSE 0 END) covers, SUM(CASE WHEN p.cover_file<>'' OR p.cover_url LIKE 'http%' THEN 1 ELSE 0 END) withCover FROM project_products pp JOIN tk_products p ON p.id=pp.product_id WHERE pp.project_id=?").get(projectId);
      return { kept: r.kept || 0, dropped: r.dropped || 0, tagged: r.tagged || 0, gridded: r.gridded || 0, covers: r.covers || 0, withCover: r.withCover || 0 };
    },

    // ---------- Echotik 详情页 UI 采集（区间概览 / 每日销量 / 评论首页 / 覆盖状态） ----------
    // 覆盖状态的规则和工具包 save() 一样：概览读到就 complete；每日销量读满区间每一天、且合计与概览销量对得上才 complete；
    // 评论首页要有排序证据才 complete。已经 complete 的记录不会被改回 partial。评论不分区间（date_start = date_end = ''）。

    /** 每款在 [start,end] 里已经 complete 的数据集、以前有没有打开过详情（touched）、上次概览里的评论数。 */
    detailState(ids = [], { start, end }) {
      const cov = db.prepare(`SELECT dataset, status FROM tk_coverage WHERE product_id=? AND ((dataset IN ('detail_overview','daily_sales') AND date_start=? AND date_end=?) OR (dataset='reviews' AND date_start='' AND date_end=''))`);
      const touched = db.prepare("SELECT 1 FROM tk_coverage WHERE product_id=? AND dataset='detail_overview' LIMIT 1");
      const det = db.prepare('SELECT overview_json FROM tk_detail WHERE product_id=? AND date_start=? AND date_end=?');
      const out = new Map();
      for (const id of ids) {
        const rows = cov.all(id, start, end);
        const overview = parseJson(det.get(id, start, end)?.overview_json, null);
        out.set(id, {
          complete: rows.filter((r) => r.status === 'complete').map((r) => r.dataset),
          statuses: Object.fromEntries(rows.map((r) => [r.dataset, r.status])),
          touched: Boolean(touched.get(id)),
          reviewCount: overview?.reviewCount ?? null,
        });
      }
      return out;
    },

    /** 一款的采集结果（Ego 脚本的 __EGO_ITEM__ 行）一个事务落库，顺带更新 tk_products 上的月销、评论统计和详情摘要。 */
    saveDetailItem(item = {}, { start, end, days }) {
      const id = String(item.id || '');
      if (!id) throw new Error('采集结果缺商品 ID');
      const expectedDays = Array.isArray(days) ? days.length : Number(days) || 0;
      const at = nowIso();
      const blockedAuth = BLOCKED_AUTH.includes(item.blocked);
      const out = { id, rank: item.rank ?? null, statuses: {}, blocked: item.blocked || '', dailyDays: item.daily ? item.daily.length : null, reviewRows: item.reviews ? (item.reviews.rows || []).length : null };
      const upsert = db.prepare(`INSERT INTO tk_coverage(product_id,dataset,date_start,date_end,status,expected,collected,last_error,sort_evidence,checked_at) VALUES(?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(product_id,dataset,date_start,date_end) DO UPDATE SET status=excluded.status, expected=excluded.expected, collected=excluded.collected,
        last_error=excluded.last_error, sort_evidence=excluded.sort_evidence, checked_at=excluded.checked_at
        WHERE excluded.status='complete' OR tk_coverage.status<>'complete'`);
      const blocked = db.prepare(`INSERT OR IGNORE INTO tk_coverage(product_id,dataset,date_start,date_end,status,expected,collected,last_error,checked_at) VALUES(?,?,?,?,'blocked_auth',?,0,?,?)`);
      const range = (dataset) => (dataset === 'reviews' ? ['', ''] : [start, end]);
      const markBlocked = (dataset, expected) => blocked.run(id, dataset, ...range(dataset), expected, `采集时遇到登录/验证（${item.blocked}）`, at);
      const plan = itemCoverage(item, { days: expectedDays });
      const expectedOf = { detail_overview: 1, daily_sales: expectedDays, reviews: REVIEW_PAGE_SIZE };
      store.transaction(() => {
        if (item.overview) {
          const prev = parseJson(db.prepare('SELECT overview_json FROM tk_detail WHERE product_id=? AND date_start=? AND date_end=?').get(id, start, end)?.overview_json, {});
          const merged = { ...prev };
          for (const k of PERIOD_FIELDS) merged[k] = item.overview[k] ?? null;
          for (const [k, v] of Object.entries(item.overview)) if (!PERIOD_FIELDS.includes(k) && v != null) merged[k] = v;
          db.prepare('INSERT INTO tk_detail(product_id,date_start,date_end,overview_json,captured_at) VALUES(?,?,?,?,?) ON CONFLICT(product_id,date_start,date_end) DO UPDATE SET overview_json=excluded.overview_json, captured_at=excluded.captured_at')
            .run(id, start, end, toJson(merged), at);
        }
        if (Array.isArray(item.daily)) {
          db.prepare('DELETE FROM tk_daily_sales WHERE product_id=? AND sales_date BETWEEN ? AND ?').run(id, start, end);
          const write = db.prepare('INSERT INTO tk_daily_sales(product_id,sales_date,units,captured_at) VALUES(?,?,?,?) ON CONFLICT(product_id,sales_date) DO UPDATE SET units=excluded.units, captured_at=excluded.captured_at');
          for (const r of item.daily) write.run(id, r.date, r.units, at);
          out.dailySum = plan.daily_sales?.sum ?? null;
        }
        if (item.reviews) {
          // 评论首页每次完整采到都整页替换（工具包删掉旧的 ui50-low 行再写）
          db.prepare('DELETE FROM tk_reviews WHERE product_id=?').run(id);
          const insert = db.prepare('INSERT INTO tk_reviews(product_id,position,rating,sku,review_time,text,media_json,sort_evidence,captured_at) VALUES(?,?,?,?,?,?,?,?,?)');
          (item.reviews.rows || []).forEach((r, i) => insert.run(id, r.position ?? i + 1, r.rating ?? null, r.sku ?? null, r.time ?? null, r.text ?? null, toJson(r.media || []), item.reviews.sortEvidence || null, at));
        }
        for (const dataset of DETAIL_DATASETS) {
          const c = plan[dataset];
          if (c) upsert.run(id, dataset, ...range(dataset), c.status, c.expected, c.collected, c.error, c.sortEvidence ?? null, at);
          else if (blockedAuth) markBlocked(dataset, expectedOf[dataset]);
        }
        repo.refreshDetailEnrichment(id, { start, end });
      });
      for (const [dataset, row] of Object.entries(repo.detailCoverage([id], { start, end }).get(id) || {})) out.statuses[dataset] = row?.status || 'not_collected';
      touch('product', { id });
      return out;
    },

    /** 从详情表重算 tk_products 上派生的字段：monthly（逐日合计成月）、reviewStats、detail 摘要、缺上架时间时补预估上架时间。 */
    refreshDetailEnrichment(id, { start, end } = {}) {
      const p = repo.getProduct(id);
      if (!p) return null;
      const patch = {};
      const daily = db.prepare('SELECT sales_date, units FROM tk_daily_sales WHERE product_id=? ORDER BY sales_date').all(id);
      if (daily.length) {
        const monthly = {};
        for (const r of daily) { const m = r.sales_date.slice(0, 7); monthly[m] = (monthly[m] || 0) + (Number(r.units) || 0); }
        patch.monthly = monthly;
      }
      const row = (start && end ? db.prepare('SELECT * FROM tk_detail WHERE product_id=? AND date_start=? AND date_end=?').get(id, start, end) : null)
        || db.prepare('SELECT * FROM tk_detail WHERE product_id=? ORDER BY captured_at DESC LIMIT 1').get(id);
      const overview = row ? parseJson(row.overview_json, {}) : null;
      const reviewCov = db.prepare("SELECT status, sort_evidence, checked_at FROM tk_coverage WHERE product_id=? AND dataset='reviews' AND date_start='' AND date_end=''").get(id);
      if (reviewCov?.status === 'complete') {
        const rows = db.prepare('SELECT rating, text, sku FROM tk_reviews WHERE product_id=? ORDER BY position').all(id);
        const total = parseNumber(overview?.reviewCount) ?? p.reviews ?? null;
        patch.reviews = { ...reviewStats(rows, { total, pageSize: REVIEW_PAGE_SIZE, capturedAt: reviewCov.checked_at }), sortEvidence: reviewCov.sort_evidence || '' };
      }
      repo.mergeProductEnrichment(id, patch);
      if (overview) {
        const dailyIn = daily.filter((d) => d.sales_date >= row.date_start && d.sales_date <= row.date_end);
        const dailyCov = db.prepare("SELECT status FROM tk_coverage WHERE product_id=? AND dataset='daily_sales' AND date_start=? AND date_end=?").get(id, row.date_start, row.date_end);
        const detail = {
          range: { start: row.date_start, end: row.date_end },
          periodSales: parseNumber(overview.sales), periodSalesDisplay: overview.sales ?? null,
          periodGmv: parseNumber(String(overview.gmv || '').split('；')[0]), periodGmvDisplay: overview.gmv ?? null,
          newCreators: countOf(overview.creators), newVideos: countOf(overview.videos), newLives: countOf(overview.lives),
          priceRange: overview.price ?? null, commission: overview.commission ?? null, promotion: overview.promotion ?? null,
          shipping: overview.shipping ?? null, reviewCount: parseNumber(overview.reviewCount), listedAtDisplay: overview.age ?? null,
          dailyDays: dailyIn.length, dailyComplete: dailyCov?.status === 'complete', capturedAt: row.captured_at,
        };
        db.prepare('UPDATE tk_products SET detail_json=? WHERE id=?').run(toJson(detail), id);
        const listed = !p.listed_at && overview.age ? parseDate(overview.age) : '';
        if (listed) db.prepare('UPDATE tk_products SET listed_at=? WHERE id=?').run(listed, id);
      }
      return repo.getProduct(id);
    },

    /** id → { detail_overview, daily_sales, reviews }，每项是覆盖记录或 null（没采过）。 */
    detailCoverage(ids = [], { start, end }) {
      const wanted = new Set(ids.map(String));
      const out = new Map([...wanted].map((id) => [id, Object.fromEntries(DETAIL_DATASETS.map((d) => [d, null]))]));
      const rows = db.prepare(`SELECT * FROM tk_coverage WHERE (dataset IN ('detail_overview','daily_sales') AND date_start=? AND date_end=?) OR (dataset='reviews' AND date_start='' AND date_end='')`).all(start, end);
      for (const r of rows) if (wanted.has(r.product_id)) out.get(r.product_id)[r.dataset] = parseCoverage(r);
      return out;
    },
    /** 有没有页面逐日销量（有的话 assets.collect 的接口趋势不再覆盖月销）。 */
    hasDailySales: (id) => Boolean(db.prepare('SELECT 1 FROM tk_daily_sales WHERE product_id=? LIMIT 1').get(id)),
    listDetailRanges: (id) => db.prepare('SELECT date_start, date_end, captured_at FROM tk_detail WHERE product_id=? ORDER BY captured_at DESC').all(id).map((r) => ({ start: r.date_start, end: r.date_end, capturedAt: r.captured_at })),
    getDetailOverview(id, { start, end }) {
      const r = db.prepare('SELECT * FROM tk_detail WHERE product_id=? AND date_start=? AND date_end=?').get(id, start, end);
      return r ? { ...parseJson(r.overview_json, {}), capturedAt: r.captured_at } : null;
    },
    listDailySales(id, { start = '', end = '' } = {}) {
      const rows = start && end
        ? db.prepare('SELECT sales_date, units, captured_at FROM tk_daily_sales WHERE product_id=? AND sales_date BETWEEN ? AND ? ORDER BY sales_date').all(id, start, end)
        : db.prepare('SELECT sales_date, units, captured_at FROM tk_daily_sales WHERE product_id=? ORDER BY sales_date').all(id);
      return rows.map((r) => ({ date: r.sales_date, units: r.units, capturedAt: r.captured_at }));
    },
    listReviews: (id) => db.prepare('SELECT * FROM tk_reviews WHERE product_id=? ORDER BY position').all(id)
      .map((r) => ({ position: r.position, rating: r.rating, sku: r.sku, time: r.review_time, text: r.text, media: parseJson(r.media_json, []), sortEvidence: r.sort_evidence || '', capturedAt: r.captured_at })),
    listCoverage: (id) => db.prepare('SELECT * FROM tk_coverage WHERE product_id=? ORDER BY dataset, date_start').all(id).map(parseCoverage),


    // ---------- 匹配 ----------
    saveMatches(projectId, brandId, rows) {
      store.transaction(() => {
        db.prepare('DELETE FROM matches WHERE project_id=? AND brand_id=?').run(projectId, brandId);
        const ins = db.prepare('INSERT INTO matches(project_id,brand_id,product_id,score,tier,hits_json,computed_at) VALUES(?,?,?,?,?,?,?)');
        const t = nowIso();
        for (const r of rows) ins.run(projectId, brandId, r.productId, r.score, r.tier, toJson({ sub: r.sub, signature: r.signature, hits: r.hits, missing: r.missing, negative: r.negative }), t);
      });
    },
    listMatches(projectId, { brandId = '', productId = '' } = {}) {
      const where = ['project_id=?']; const args = [projectId];
      if (brandId) { where.push('brand_id=?'); args.push(brandId); }
      if (productId) { where.push('product_id=?'); args.push(productId); }
      return db.prepare(`SELECT * FROM matches WHERE ${where.join(' AND ')} ORDER BY score DESC`).all(...args)
        .map((r) => ({ projectId: r.project_id, brandId: r.brand_id, productId: r.product_id, score: r.score, tier: r.tier, ...parseJson(r.hits_json, {}), computedAt: r.computed_at }));
    },
    matchTierCounts(projectId) {
      return db.prepare('SELECT brand_id, tier, COUNT(*) n FROM matches WHERE project_id=? GROUP BY brand_id, tier').all(projectId);
    },

    // ---------- 漏斗 ----------
    saveFunnel(projectId, brandId, productId, result, manual) {
      db.prepare(`INSERT INTO funnel(project_id,brand_id,product_id,rounds_json,reached,verdict,reason,manual_json,updated_at) VALUES(?,?,?,?,?,?,?,?,?)
        ON CONFLICT(project_id,brand_id,product_id) DO UPDATE SET rounds_json=excluded.rounds_json, reached=excluded.reached, verdict=excluded.verdict, reason=excluded.reason, manual_json=excluded.manual_json, updated_at=excluded.updated_at`)
        .run(projectId, brandId, productId, toJson(result.rounds), result.reached, result.destination, result.reason, toJson(manual || {}), nowIso());
    },
    getFunnel(projectId, brandId, productId) {
      const r = db.prepare('SELECT * FROM funnel WHERE project_id=? AND brand_id=? AND product_id=?').get(projectId, brandId, productId);
      return r && { projectId, brandId, productId, rounds: parseJson(r.rounds_json, []), reached: r.reached, destination: r.verdict, reason: r.reason, manual: parseJson(r.manual_json, {}), updatedAt: r.updated_at };
    },
    listFunnel(projectId, { brandId = '', destination = '' } = {}) {
      const where = ['project_id=?']; const args = [projectId];
      if (brandId) { where.push('brand_id=?'); args.push(brandId); }
      if (destination) { where.push('verdict=?'); args.push(destination); }
      return db.prepare(`SELECT * FROM funnel WHERE ${where.join(' AND ')}`).all(...args)
        .map((r) => ({ projectId, brandId: r.brand_id, productId: r.product_id, rounds: parseJson(r.rounds_json, []), reached: r.reached, destination: r.verdict, reason: r.reason, manual: parseJson(r.manual_json, {}), updatedAt: r.updated_at }));
    },
    manualFor(projectId, brandId) {
      return Object.fromEntries(db.prepare('SELECT product_id, manual_json FROM funnel WHERE project_id=? AND brand_id=?').all(projectId, brandId).map((r) => [r.product_id, parseJson(r.manual_json, {})]));
    },
    /** 删掉某个“品牌”下这些商品以外的漏斗行（矩阵每次重建后，不在项目里的款不留旧结论）。 */
    pruneFunnel(projectId, brandId, keepIds = []) {
      const keep = new Set(keepIds);
      const del = db.prepare('DELETE FROM funnel WHERE project_id=? AND brand_id=? AND product_id=?');
      store.transaction(() => { for (const r of db.prepare('SELECT product_id FROM funnel WHERE project_id=? AND brand_id=?').all(projectId, brandId)) if (!keep.has(r.product_id)) del.run(projectId, brandId, r.product_id); });
    },

    // ---------- 矩阵（规则 v1.2：硬门 → 落格 → 语言 → 判格 → 格内择优 → 配额） ----------
    saveMatrix(projectId, { rows = [], data = {}, version = '' }) {
      const t = nowIso();
      store.transaction(() => {
        db.prepare('DELETE FROM matrix_rows WHERE project_id=?').run(projectId);
        const ins = db.prepare('INSERT INTO matrix_rows(project_id,product_id,status,cell3,cell2,row_json,updated_at) VALUES(?,?,?,?,?,?,?)');
        for (const r of rows) ins.run(projectId, r.id, r.status || '', r.cell3 || '', r.cell2 || '', toJson(r), t);
        db.prepare(`INSERT INTO matrix_builds(project_id,version,data_json,built_at) VALUES(?,?,?,?)
          ON CONFLICT(project_id) DO UPDATE SET version=excluded.version, data_json=excluded.data_json, built_at=excluded.built_at`).run(projectId, version, toJson(data), t);
      });
    },
    getMatrix(projectId) {
      const r = db.prepare('SELECT * FROM matrix_builds WHERE project_id=?').get(projectId);
      return r ? { ...parseJson(r.data_json, {}), version: r.version, builtAt: r.built_at } : null;
    },
    listMatrixRows(projectId, { status = '', cell3 = '', cell2 = '', ids = null } = {}) {
      const where = ['project_id=?']; const args = [projectId];
      if (status) { where.push('status=?'); args.push(status); }
      if (cell3) { where.push('cell3=?'); args.push(cell3); }
      if (cell2) { where.push('cell2=?'); args.push(cell2); }
      const rows = db.prepare(`SELECT row_json FROM matrix_rows WHERE ${where.join(' AND ')}`).all(...args).map((r) => parseJson(r.row_json, {}));
      return ids ? rows.filter((r) => ids.has(r.id)) : rows;
    },
    getMatrixRow(projectId, productId) {
      const r = db.prepare('SELECT row_json FROM matrix_rows WHERE project_id=? AND product_id=?').get(projectId, productId);
      return r ? parseJson(r.row_json, {}) : null;
    },

    // ---------- 打样名单 ----------
    listSelections: (projectId) => db.prepare(`SELECT * FROM selections ${projectId ? 'WHERE project_id=?' : ''} ORDER BY style_code, created_at`).all(...(projectId ? [projectId] : [])).map(parseSelection),
    getSelection: (id) => parseSelection(db.prepare('SELECT * FROM selections WHERE id=?').get(id)),
    getSelectionByProduct: (projectId, productId) => parseSelection(db.prepare('SELECT * FROM selections WHERE project_id=? AND product_id=?').get(projectId, productId)),
    nextStyleCode(prefix = 'QYFTK') {
      const rows = db.prepare('SELECT style_code FROM selections WHERE style_code LIKE ?').all(`${prefix}%`);
      const max = rows.reduce((m, r) => Math.max(m, Number(String(r.style_code).slice(prefix.length)) || 0), 0);
      return `${prefix}${String(max + 1).padStart(2, '0')}`;
    },
    createSelection({ projectId, productId, brandId = '', createdBy = '', styleCodePrefix = 'QYFTK', notes = '' }) {
      const existing = repo.getSelectionByProduct(projectId, productId);
      if (existing) return existing;
      const id = newId('s_');
      const t = nowIso();
      db.prepare('INSERT INTO selections(id,project_id,product_id,brand_id,status,style_code,notes,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(id, projectId, productId, brandId, 'selected', repo.nextStyleCode(styleCodePrefix), notes, createdBy, t, t);
      touch('selection', { id, projectId });
      return repo.getSelection(id);
    },
    updateSelection(id, patch = {}) {
      const s = repo.getSelection(id);
      if (!s) return null;
      const n = { ...s, ...patch };
      for (const key of ['pricing', 'competitors', 'copy', 'fusion', 'supply']) if (patch[key] && typeof patch[key] === 'object' && !patch[`replace_${key}`]) n[key] = { ...s[key], ...patch[key] };
      db.prepare('UPDATE selections SET brand_id=?,status=?,style_code=?,pricing_json=?,competitors_json=?,copy_json=?,fusion_json=?,supply_json=?,notes=?,owner=?,updated_at=? WHERE id=?')
        .run(n.brandId || '', n.status, n.styleCode || '', toJson(n.pricing), toJson(n.competitors), toJson(n.copy), toJson(n.fusion), toJson(n.supply), n.notes || '', n.owner || '', nowIso(), id);
      touch('selection', { id, projectId: s.projectId });
      return repo.getSelection(id);
    },
    deleteSelection(id) {
      const s = repo.getSelection(id);
      db.prepare('DELETE FROM selections WHERE id=?').run(id);
      if (s) touch('selection', { id, projectId: s.projectId });
    },

    // ---------- 素材 ----------
    addAsset({ selectionId = '', productId = '', kind, url = '', localPath = '', source = '', label = '', meta = {}, createdBy = '' }) {
      if (url) {
        const dup = db.prepare('SELECT id FROM assets WHERE selection_id=? AND kind=? AND url=?').get(selectionId, kind, url);
        if (dup) {
          if (localPath) db.prepare('UPDATE assets SET local_path=?, meta_json=? WHERE id=?').run(localPath, toJson(meta), dup.id);
          return repo.getAsset(dup.id);
        }
      }
      const id = newId('a_');
      db.prepare('INSERT INTO assets(id,selection_id,product_id,kind,url,local_path,source,label,meta_json,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
        .run(id, selectionId, productId, kind, url, localPath, source, label, toJson(meta), createdBy, nowIso());
      touch('asset', { id, selectionId });
      return repo.getAsset(id);
    },
    getAsset: (id) => parseAsset(db.prepare('SELECT * FROM assets WHERE id=?').get(id)),
    listAssets: (selectionId) => db.prepare('SELECT * FROM assets WHERE selection_id=? ORDER BY kind, created_at').all(selectionId).map(parseAsset),
    updateAsset(id, patch = {}) {
      const a = repo.getAsset(id);
      if (!a) return null;
      const n = { ...a, ...patch };
      db.prepare('UPDATE assets SET kind=?,url=?,local_path=?,label=?,meta_json=? WHERE id=?').run(n.kind, n.url, n.localPath, n.label, toJson(n.meta), id);
      return repo.getAsset(id);
    },
    deleteAsset: (id) => db.prepare('DELETE FROM assets WHERE id=?').run(id),

    // ---------- 生图 ----------
    createGeneration(g) {
      const id = g.id || newId('g_');
      db.prepare('INSERT INTO generations(id,project_id,selection_id,kind,prompt,model,size,quality,ratio,refs_json,status,parent_id,job_id,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(id, g.projectId || '', g.selectionId || '', g.kind || 'fusion', g.prompt || '', g.model || '', g.size || '', g.quality || '', g.ratio || '', toJson(g.refs || []), g.status || 'queued', g.parentId || '', g.jobId || '', g.createdBy || '', nowIso());
      touch('generation', { id, selectionId: g.selectionId });
      return repo.getGeneration(id);
    },
    getGeneration: (id) => parseGeneration(db.prepare('SELECT * FROM generations WHERE id=?').get(id)),
    listGenerations({ selectionId, projectId, limit = 200 } = {}) {
      const where = []; const args = [];
      if (selectionId != null) { where.push('selection_id=?'); args.push(selectionId); }
      if (projectId) { where.push('project_id=?'); args.push(projectId); }
      return db.prepare(`SELECT * FROM generations ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`).all(...args, limit).map(parseGeneration);
    },
    updateGeneration(id, patch = {}) {
      const g = repo.getGeneration(id);
      if (!g) return null;
      const map = { status: 'status', requestId: 'request_id', outputPath: 'output_path', metadataPath: 'metadata_path', width: 'width', height: 'height', errorCode: 'error_code', error: 'error', finishedAt: 'finished_at', jobId: 'job_id', size: 'size', model: 'model' };
      const sets = []; const args = [];
      for (const [k, c] of Object.entries(map)) if (k in patch) { sets.push(`${c}=?`); args.push(patch[k] ?? ''); }
      if ('usage' in patch) { sets.push('usage_json=?'); args.push(toJson(patch.usage)); }
      if ('isFinal' in patch) { sets.push('is_final=?'); args.push(patch.isFinal ? 1 : 0); }
      if (sets.length) db.prepare(`UPDATE generations SET ${sets.join(',')} WHERE id=?`).run(...args, id);
      touch('generation', { id, selectionId: g.selectionId });
      return repo.getGeneration(id);
    },
  };
  return repo;
}
