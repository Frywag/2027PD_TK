// 原默认召回：图搜8页 + 每关键词2页 + 原seed_ids选5种子、各2页。
// 原Python保留；本入口只适配Ego，不执行长周期、清洗、定价或数据库写入。
import { readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createEgoAdapter } from '../src/providers/ego-adapter.mjs';
import { parseNumber } from '../src/domain/products.mjs';
import { main as discoveryMain } from './collect-pricing-ego.mjs';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const original = join(root, 'data/skills/echotik-pricing-workflow_20261127_fixed(Echotik的采集skill）/echotik-pricing-workflow/scripts');
export function legacyPlan(python, tagsFile, seedFile) {
  const code = 'import sys,json;sys.path.insert(0,sys.argv[1]);from recall_expand import broaden_keywords,seed_ids;t=json.load(open(sys.argv[2],encoding="utf-8"));k=t.get("keywords_en") or [];assert k,"keywords_en missing";b=broaden_keywords(t);print(json.dumps({"keywords":k+[x for x in b if x not in k],"seeds":seed_ids(sys.argv[3],5)}))';
  const r = spawnSync(python, ['-c', code, original, tagsFile, seedFile], { encoding: 'utf8', timeout: 15000, windowsHide: true });
  if (r.error || r.status !== 0) throw new Error('原关键词/种子配置失败：' + (r.error?.message || r.stderr).slice(-400));
  return JSON.parse(r.stdout);
}
export function recallRow(raw, sources) {
  if (typeof raw.product_id !== 'string' || !/^\d{10,25}$/.test(raw.product_id)) throw new Error('召回ID必须为无损字符串');
  return { id: raw.product_id, echotik_url: `https://echotik.live/products/${raw.product_id}`,
    name: raw.product_name || raw.product_title || '', cat: raw.category || '',
    price: raw.avg_price || raw.real_price || raw.min_price || '',
    q90: raw.total_sale_nd_cnt ?? '', total_sale_cnt: raw.total_sale_cnt ?? '',
    gmv90: parseNumber(raw.total_sale_gmv_nd_amt) ?? '',
    cover_url: raw.cover_url || '', recall_sources: sources, _raw: raw,
    shipping_verified: false, shipping_price: null, is_free_shipping: null,
    recall_window_note: '兼容原recall_expand字段q90；原扩展请求无显式dateRange，不作为已核实90天或366天定价值' };
}
export async function runRecall(
  { image, tags, outdir, space, command, python, poolInput, paceMs = 0, jitterMs = 0, restEvery = 0, restMs = 0, maxKeywords = 0, maxSeeds = 0, targetFirst = false, targetRow = null, similarLimit = 50, includeImageSearch = true, imagePages = 8 },
  { ego, plan = legacyPlan, collect = discoveryMain, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {},
) {
  if (!existsSync(outdir) || !statSync(outdir).isDirectory()) throw new Error('输出目录不存在');
  for (const f of ['auto_90d.json', 'expanded_pool.json', 'recall_status.json', 'image_partial.json']) if (existsSync(join(outdir, f))) throw new Error('拒绝覆盖已有召回目录，请指定新目录');
  const cfg = JSON.parse(readFileSync(tags, 'utf8'));
  if (!cfg.keywords_en?.length) throw new Error('目标配置缺keywords_en');
  const adapter = ego || createEgoAdapter({ ...(command ? { command } : {}) });
  const status = { defaults: { image_pages: 8, image_per_page: 30, keyword_pages: 2, keyword_per_page: 30, similar_seeds: 5, similar_pages: 2, similar_per_page: 10 }, phase: 'image', complete: false, stopped: false, completed_requests: [], warnings: [] };
  if (poolInput) {
    const input = resolve(poolInput);
    if (!existsSync(input) || input === resolve(join(outdir, 'expanded_pool.json')) || input === resolve(join(outdir, 'recall_status.json'))) throw new Error('本地候选池文件无效或会覆盖输出');
    const doc = JSON.parse(readFileSync(input, 'utf8'));
    const rows = Array.isArray(doc.rows) ? doc.rows : [];
    if (!rows.length || (doc.n != null && Number(doc.n) !== rows.length)) throw new Error('候选池为空或数量声明不一致');
    const pool = new Map(), sources = new Map();
    for (const item of rows) {
      const raw = item._raw || item;
      const id = String(item.id || item.product_id || raw.product_id || '').trim();
      if (!/^[0-9]{10,25}$/.test(id) || pool.has(id)) throw new Error('本地候选池商品ID缺失、重复或格式错误');
      raw.product_id = id;
      pool.set(id, raw);
      sources.set(id, Array.isArray(item.recall_sources) ? item.recall_sources : ['local-pool']);
    }
    status.phase = 'done'; status.complete = true; status.current = null;
    status.source = 'local-pool'; status.input = input; status.pool_count = pool.size;
    status.warnings.push('复用本地多路召回候选，不重复调用Ego网页搜索；后续年度数据仍需逐款核验');
    const normalized = [...pool].map(([id, raw]) => recallRow({ ...raw, product_id: id }, sources.get(id)));
    writeFileSync(join(outdir, 'expanded_pool.json'), JSON.stringify({ source: '已验证本地多路召回候选池', input, style_tags: tags, n: normalized.length, rows: normalized, complete: true, stopped: false, warnings: status.warnings }, null, 2), { flag: 'wx' });
    writeFileSync(join(outdir, 'recall_status.json'), JSON.stringify(status, null, 2), { flag: 'wx' });
    return status;
  }
  const saveStatus = () => writeFileSync(join(outdir, 'recall_status.json'), JSON.stringify(status, null, 2));
  saveStatus();
  const pool = new Map(), sources = new Map();
  let expandedStarted = false;
  const savePool = () => {
    const rows = [...pool].map(([id, r]) => recallRow(r, sources.get(id)));
    writeFileSync(join(outdir, 'expanded_pool.json'), JSON.stringify({ source: '原Python默认多路召回规则，Ego页面授权', style_tags: tags, keywords_en: status.keywords || [], seeds: status.seeds || [], n: rows.length, rows, complete: status.complete, stopped: status.stopped, warnings: status.warnings, image_source: 'auto_90d.json' }, null, 2));
  };
  const addToPool = (raw, source) => {
    const id = String(raw?.product_id || '');
    if (!/^\d{10,25}$/.test(id)) return;
    if (!pool.has(id)) pool.set(id, { ...raw, product_id: id });
    if (!sources.has(id)) sources.set(id, []);
    if (source && !sources.get(id).includes(source)) sources.get(id).push(source);
  };
  let liveHits = 0;
  const waitPace = async () => {
    if (paceMs <= 0 && restMs <= 0) return;
    liveHits += 1;
    if (restEvery > 0 && restMs > 0 && liveHits % restEvery === 0) {
      await sleep(restMs + Math.floor(Math.random() * Math.max(0, jitterMs)));
    } else if (paceMs > 0) {
      await sleep(paceMs + Math.floor(Math.random() * Math.max(0, jitterMs)));
    }
  };
  try {
    // 原款优先模式：直接把原款入池 + 抓原款详情页销量下方的「相似商品」为主 + 前2高销相似款二跳 + 核心关键词补盲（不走容易搜不到原款的以图搜款）
    if (targetFirst && /^\d{10,25}$/.test(String(cfg.target_id || ''))) {
      const targetId = String(cfg.target_id);
      if (targetRow) addToPool({ ...targetRow, product_id: targetId }, 'target:self');
      status.mode = 'target-similar-first';
      status.phase = 'target-similar';
      expandedStarted = true;
      const keywords = (maxKeywords > 0 ? cfg.keywords_en.slice(0, maxKeywords) : cfg.keywords_en).filter(Boolean);
      status.keywords = keywords;
      status.seeds = [targetId];
      saveStatus(); savePool();

      const runOneRoute = async (route) => {
        status.current = { ...route, page: 1 }; saveStatus();
        let batch;
        if (adapter.echotikRecallBatch) {
          const out = await adapter.echotikRecallBatch({ ...route, taskSpace: space, background: true, ...(route.kind === 'keyword' ? { pageOnly: true, pages: 2 } : {}) });
          batch = out?.pages || [];
        } else {
          const page1 = await adapter.echotikRecallPage({ ...route, page: 1, taskSpace: space, background: true });
          batch = page1?.page ? [page1.page] : [];
        }
        for (let i = 0; i < batch.length; i++) {
          const r = batch[i];
          if (!r || !Array.isArray(r.rows)) continue;
          const file = 'recall-page-' + String(status.completed_requests.length + 1).padStart(3, '0') + '.json';
          writeFileSync(join(outdir, file), JSON.stringify({ route, response: r }, null, 2), { flag: 'wx' });
          for (const raw of r.rows) {
            if (typeof raw?.product_id === 'string' && /^\d{10,25}$/.test(raw.product_id)) addToPool(raw, route.source);
          }
          status.completed_requests.push({ ...route, page: r.page || (i + 1), count: r.rows.length, file });
          saveStatus(); savePool();
        }
      };

      const isFatalErr = (err) => /ECHOTIK_LOGIN_REQUIRED|ECHOTIK_CAPTCHA|ECHOTIK_QUOTA|ECHOTIK_RATE_LIMITED|USER_CONTROL/.test(String(err?.message || ''));
      const runSafeRoute = async (route, label) => {
        try {
          await runOneRoute(route);
        } catch (err) {
          if (isFatalErr(err)) throw err;
          status.warnings.push(`${label}跳过（继续后续召回）：${String(err?.message || err).slice(0, 160)}`);
          saveStatus();
        }
      };

      // ① 主力：直接抓原款销量下方的「相似商品」
      await runSafeRoute({ kind: 'similar', productId: targetId, limit: similarLimit, source: `similar:${targetId}` }, `原款相似商品(${targetId})`);

      // ② 视觉全量搜：以图搜款翻完所有页（最多 8 页，纯页面读取，绝不点「导出 200 条」防风控）
      if (includeImageSearch && image && existsSync(image) && adapter.echotikRecallBatch) {
        await waitPace();
        const ext = String(image).toLowerCase().endsWith('.png') ? 'png' : String(image).toLowerCase().endsWith('.webp') ? 'webp' : 'jpeg';
        const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'jpeg';
        await runSafeRoute({
          kind: 'image',
          imageBase64: readFileSync(image).toString('base64'),
          filename: `target.${ext}`,
          mime,
          pages: Math.max(1, Math.min(8, Number(imagePages) || 8)),
          pageOnly: true,
          source: 'image:full',
        }, '以图搜款');
      }

      // ③ 补充：从已召回池挑销量最高的 1 款做二跳相似 + 前 2~3 组核心词网页补盲
      const extraSeedCount = Math.max(0, Number(maxSeeds || 2) - 1);
      const hopSeeds = [...pool.values()]
        .filter((r) => String(r.product_id) !== targetId)
        .sort((a, b) => (parseNumber(b.total_sale_cnt ?? b.total_sale_nd_cnt) ?? 0) - (parseNumber(a.total_sale_cnt ?? a.total_sale_nd_cnt) ?? 0))
        .slice(0, extraSeedCount)
        .map((r) => String(r.product_id));
      status.seeds = [targetId, ...hopSeeds];
      const extraRoutes = [
        ...hopSeeds.map((pid) => ({ kind: 'similar', productId: pid, limit: 20, source: `similar:${pid}` })),
        ...keywords.map((keyword) => ({ kind: 'keyword', keyword, source: `keyword:${keyword}` })),
      ];
      for (const route of extraRoutes) {
        await waitPace();
        await runSafeRoute(route, route.kind === 'similar' ? `二跳相似(${route.productId})` : `关键词(${route.keyword})`);
      }
      status.phase = 'done'; status.complete = true; status.current = null;
      status.warnings.push('已按原款优先融合模式召回：原款自带入池 + 原款销量下方「相似商品」 + 轻量以图搜款(2页) + 核心词补盲；后续366天总销售额仍需逐款核验');
      saveStatus(); savePool();
      return status;
    }

    const seedFile = join(outdir, 'auto_90d.json');
    // 仅复用同一打样记录、同日、同主图的完整结果。
    const {createHash}=await import('node:crypto');
    const key=existsSync(image)&&/^\d{10,25}$/.test(cfg.target_id||'') ? createHash('sha256').update(readFileSync(image)).digest('hex') : null;
    const {readdirSync}=await import('node:fs');
    const base=dirname(dirname(resolve(outdir)));
    const prior=key && base.startsWith(join(root,'data','pricing-runs')+ (await import('node:path')).sep) ? readdirSync(base).filter(d=>/^j_\w+$/.test(d)).flatMap(d=>readdirSync(join(base,d)).filter(x=>/^recall-\d+$/.test(x)).map(x=>join(base,d,x,'auto_90d.json'))).filter(existsSync).sort((a,b)=>statSync(b).mtimeMs-statSync(a).mtimeMs) : [];
    for(const f of prior){
      let old;try{old=JSON.parse(readFileSync(f,'utf8'));}catch{continue;}
      if(old.complete && old.n>0 && old.image_sha256===key && old.date_range_days===90 && old.base_date===new Date().toLocaleDateString('sv-SE',{timeZone:'Asia/Shanghai'}) && old.image===image){
        writeFileSync(seedFile,JSON.stringify(old),{flag:'wx'});status.reusedImage=f;break;
      }
    }
    if(!status.reusedImage) await collect(['--image', image, '--out', seedFile, '--space', space, '--max-pages', '8'], { ego: adapter, exportLimit: 200 });
    const p = plan(python, tags, seedFile);
    const keywords = maxKeywords > 0 ? p.keywords.slice(0, maxKeywords) : p.keywords;
    const seeds = maxSeeds > 0 ? p.seeds.slice(0, maxSeeds) : p.seeds;
    status.keywords = keywords; status.seeds = seeds;
    status.phase = 'expanded'; expandedStarted = true; saveStatus(); savePool();
    const routes = [...keywords.map(keyword => ({ kind: 'keyword', keyword, source: 'keyword:' + keyword })), ...seeds.map(productId => ({ kind: 'similar', productId, source: 'similar:' + productId }))];
    const resume=key && status.reusedImage ? readdirSync(base).filter(d=>/^j_\w+$/.test(d)).flatMap(d=>readdirSync(join(base,d)).filter(x=>/^(recall|verify)-\d+$/.test(x)).map(x=>join(base,d,x))).filter(d=>resolve(d)!==resolve(outdir)&&existsSync(join(d,'recall_status.json'))&&existsSync(join(d,'auto_90d.json'))).sort((a,b)=>statSync(b).mtimeMs-statSync(a).mtimeMs) : [];
    if (!status.reusedImage && routes.length) await waitPace();
    for (let rIdx = 0; rIdx < routes.length; rIdx++) {
      const route = routes[rIdx];
      let batch;
      for(const dir of resume){
        try{
          const prior=JSON.parse(readFileSync(join(dir,'recall_status.json')));
          if(!prior.stopped || !prior.reusedImage || !existsSync(join(dir,'auto_90d.json')))continue;
          const seed=JSON.parse(readFileSync(join(dir,'auto_90d.json')));
          if(seed.image_sha256!==key || seed.captured_at!==JSON.parse(readFileSync(seedFile)).captured_at)continue;
          const entries=prior.completed_requests.filter(x=>x.source===route.source);
          if(entries.length!==2)continue;
          const saved=entries.map(x=>{if(!/^recall-page-\d+\.json$/.test(x.file))throw Error();return JSON.parse(readFileSync(join(dir,x.file)));});
          if(!saved.every((v,i)=>v.route.source===route.source&&v.response.page===i+1&&v.response.rows.length===(route.kind==='keyword'?30:10)&&v.response.state==='ok'))continue;
          batch=saved.map(v=>v.response);(status.reusedRoutes??=[]).push(route.source);break;
        }catch{continue;}
      }
      if(!batch && adapter.echotikRecallBatch){
        status.current={...route,page:1};saveStatus();
        const load=()=>adapter.echotikRecallBatch({...route,taskSpace:space,background:true});
        if(route.kind==='keyword'){
          let result;
          try{result=await (await import('./echo-export.mjs')).collectExport(load);}
          catch(e){
            if(!e.message.includes('导出数量、首屏商品或唯一性不符'))throw e;
            status.warnings.push(route.keyword+'：导出校验失败，弃用文件，改读同词90天网页');saveStatus();
            result=await adapter.echotikRecallBatch({...route,pageOnly:true,taskSpace:space,background:true});
          }
          const first=result.pages[0];
          const rows=result.pages.flatMap(p=>p.rows).slice(0,60);
          if(rows.length!==Math.min(60,Number(first.meta.total))||new Set(rows.map(r=>r.product_id)).size!==rows.length)throw Error('关键词网页数量或唯一性异常');
          batch=[{...first,rows:rows.slice(0,30)}];
          if(rows.length>30)batch.push({...first,page:2,rows:rows.slice(30)});
        }else batch=(await load()).pages;
        if(!batch?.length)throw Error('未收到扩展结果');
        if (rIdx + 1 < routes.length) await waitPace();
      }
      const fromLivePage = !batch;
      for (let page = 1; page <= (batch?.length||2); page++) {
        status.current = { ...route, page }; saveStatus();
        const out = batch ? {page:batch[page-1]} : await adapter.echotikRecallPage({ ...route, page, taskSpace: space, background: true });
        if (fromLivePage && (page < 2 || rIdx + 1 < routes.length)) await waitPace();
        const r = out.page;
        if (out.ok === false || !r || r.page !== page || r.state !== 'ok' || r.status !== 200 || r.code !== 0 || !Array.isArray(r.rows)) throw new Error('扩展召回页错误');
        // 逐页原样留证，授权头不落盘。
        const file = 'recall-page-' + String(status.completed_requests.length + 1).padStart(3, '0') + '.json';
        for (const raw of r.rows) recallRow(raw, []);
        writeFileSync(join(outdir, file), JSON.stringify({ route, response: r }, null, 2), { flag: 'wx' });
        for (const raw of r.rows) {
          const id = raw.product_id;
          if (!pool.has(id)) pool.set(id, raw);
          if (!sources.has(id)) sources.set(id, []);
          if (!sources.get(id).includes(route.source)) sources.get(id).push(route.source);
        }
        status.completed_requests.push({ ...route, page, count: r.rows.length, file }); saveStatus(); savePool();
        if (!r.rows.length || (route.kind === 'similar' && r.rows.length < 10)) break;
      }
    }
    status.phase = 'done'; status.complete = true; status.current = null;
    status.warnings.push('已完成原默认请求预算，不代表平台全量；扩展请求未显式指定时间窗，必须补366天后才作正式判断');
    saveStatus(); savePool();
    return status;
  } catch (e) {
    status.stopped = true; status.error = e.message; status.warnings.push('已停止，未完成后续召回，不得当完整候选池');
    if (e.result?.pages?.length) {
      const partial = { source: '图搜中断原始页面留存', complete: false, pages: e.result.pages, upload: e.result.upload, warning: '仅完成页，不是成功采集全量' };
      writeFileSync(join(outdir, 'image_partial.json'), JSON.stringify(partial, null, 2), { flag: 'wx' });
    }
    saveStatus(); if (expandedStarted) savePool(); throw e;
  }
}
export async function main(argv = process.argv.slice(2)) {
  const a = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!['--image', '--tags', '--outdir', '--space', '--command', '--python'].includes(argv[i]) || !argv[i + 1] || a[argv[i]]) throw new Error('参数无效');
    a[argv[i]] = argv[i + 1];
  }
  for (const k of ['--image', '--tags', '--outdir', '--space']) if (!a[k]) throw new Error('缺少参数：' + k);
  const r = await runRecall({ image: resolve(a['--image']), tags: resolve(a['--tags']), outdir: resolve(a['--outdir']), space: a['--space'], command: a['--command'], python: a['--python'] || join(root, '.venv/Scripts/python.exe'), paceMs: 25000, jitterMs: 5000, restEvery: 6, restMs: 45000, maxKeywords: 3, maxSeeds: 2 });
  console.log(JSON.stringify({ complete: r.complete, defaults: r.defaults, keywords: r.keywords, seeds: r.seeds, expandedRequests: r.completed_requests.length }));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main().catch(e => { console.error(e.message); process.exitCode = 1; });
