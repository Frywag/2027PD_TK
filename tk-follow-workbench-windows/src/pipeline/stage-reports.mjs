// 第三步（格子矩阵阶段报告）与第四步（漏斗筛选与打样名单报告）HTML 报告与 Excel 导出生成器。
// 视觉与结构严格对齐用户提供的两份模板：
// - 第三步：《潜力款清单 · 格子图 · 阶段结果》暖纸风四部分可折叠报告（漏斗表 + 品牌语言卡 + 人群×场景/风格×场景热力矩阵 + 左右双图对照卡 + 放大灯箱）
// - 第四步：《平替选品 · 第4步精选 · 漏斗筛选与打样名单》青灰报告风（顶部锚点导航 + 比例漏斗条 + 逐轮4格说明与出局明细表 + 打样名单总表 + 三栏评级双图大卡 + 交各部门待补项 + 放大灯箱）
import { existsSync, readFileSync } from 'node:fs';
import { extname } from 'node:path';
import { safeJoin } from '../lib/http.mjs';
import { buildXlsx } from '../lib/xlsx.mjs';
import { CROWDS, SCENES, STYLES } from '../domain/grid.mjs';
import { MATRIX_BRAND } from '../domain/funnel.mjs';
import { renderAiAnalysisHtml } from './report-analysis.mjs';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const fmtNum = (n) => (n == null || !Number.isFinite(Number(n)) ? '—' : Math.round(Number(n)).toLocaleString('en-US'));
const fmtMoney = (n) => {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return '—';
  if (v >= 10000) return `$${(v / 10000).toFixed(1)}万`;
  return `$${Math.round(v).toLocaleString('en-US')}`;
};
const fmtPrice = (n) => (n == null || !Number.isFinite(Number(n)) || Number(n) <= 0 ? '—' : `$${Number(n).toFixed(2).replace(/\.00$/, '')}`);

/** 读取本地主图并转为内嵌 data URI（导出的单文件 HTML 离线发给同事也能完整看图）。 */
function localImageDataUri(dataDir, coverFile, cache) {
  if (!dataDir || !coverFile) return '';
  if (cache.has(coverFile)) return cache.get(coverFile);
  let uri = '';
  try {
    const abs = safeJoin(dataDir, coverFile);
    if (abs && existsSync(abs)) {
      const buf = readFileSync(abs);
      if (buf.length > 200 && buf.length <= 2 * 1024 * 1024) {
        const ext = extname(abs).toLowerCase();
        const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
        uri = `data:${mime};base64,${buf.toString('base64')}`;
      }
    }
  } catch {}
  cache.set(coverFile, uri);
  return uri;
}

/** 为某款 TK 商品挑一款最贴近的品牌官网代表图（优先同图案/同裙长/畅销前排）。 */
function pickBrandRefProduct(brandProducts = [], tkProduct = null) {
  if (!brandProducts?.length) return null;
  const tags = tkProduct?.tags || {};
  const motif = tags.motif || '';
  const len = tags.length || '';
  const color = tags.color_family || '';
  let best = null;
  let bestScore = -1;
  for (const bp of brandProducts.slice(0, 120)) {
    if (!bp.imageUrl) continue;
    const bt = bp.tags?.axes || bp.tags || {};
    const val = (k) => (typeof bt[k] === 'object' ? bt[k]?.value : bt[k]) || '';
    let sc = bp.available === false ? 0 : 2;
    if (motif && val('motif') === motif) sc += 4;
    if (len && val('length') === len) sc += 3;
    if (color && val('color_family') === color) sc += 2;
    if (bp.rank && bp.rank <= 30) sc += 2;
    if (sc > bestScore) { bestScore = sc; best = bp; }
  }
  return best || brandProducts.find((x) => x.imageUrl) || brandProducts[0] || null;
}

/** 品牌短码（用于格子内绿框标签，避免太长撑破单元格）。 */
function brandCode(name = '') {
  const s = String(name || '').trim();
  if (!s) return '';
  const parts = s.split(/[\s&+]+/).filter(Boolean);
  if (parts.length >= 2) return parts.map((w) => w[0]).join('').toUpperCase().slice(0, 3);
  return s.slice(0, 3).toUpperCase();
}

const verticalLabel = (s = '') => [...String(s)].join('<br>');

const LIGHTBOX_HTML = `
<div id="lb" role="dialog" aria-modal="true" aria-label="图片放大查看">
  <button class="x" type="button" aria-label="关闭">×</button>
  <button class="nv pv" type="button" aria-label="上一张">‹</button>
  <div class="wrapimg"><img alt=""></div>
  <div class="cap"></div>
  <button class="nv nx" type="button" aria-label="下一张">›</button>
</div>
<script>{const lb=document.getElementById('lb'),li=lb.querySelector('img'),cap=lb.querySelector('.cap');let list=[],i=0;
const show=()=>{const b=list[i];const im=b.querySelector('img');if(!im)return;li.src=im.src;li.classList.remove('big');cap.textContent=b.dataset.cap||im.alt||''};
document.addEventListener('click',e=>{const b=e.target.closest('.zb');if(!b)return;const sc=b.closest('.card,.pair,table')||document;list=[...sc.querySelectorAll('.zb')];i=Math.max(0,list.indexOf(b));show();lb.classList.add('on')});
lb.addEventListener('click',e=>{if(e.target===lb||e.target.classList.contains('wrapimg')||e.target.classList.contains('x'))lb.classList.remove('on')});
li.addEventListener('click',()=>li.classList.toggle('big'));
lb.querySelector('.pv').addEventListener('click',()=>{if(!list.length)return;i=(i-1+list.length)%list.length;show()});
lb.querySelector('.nx').addEventListener('click',()=>{if(!list.length)return;i=(i+1)%list.length;show()});
document.addEventListener('keydown',e=>{if(!lb.classList.contains('on'))return;if(e.key==='Escape')lb.classList.remove('on');if(e.key==='ArrowLeft')lb.querySelector('.pv').click();if(e.key==='ArrowRight')lb.querySelector('.nx').click()});}</script>`;

// ============================================================================
// 第三步 · 格子矩阵与潜力款阶段报告（HTML + Excel）
// ============================================================================
export function buildStep3GridReport({
  project, matrix, products = [], brands = [], brandProductsById = new Map(), dataDir = '', aiAnalysis = null,
}) {
  const m = matrix?.data || {};
  const mRows = matrix?.rows || [];
  const sm = m.summary || {};
  const cells = m.cells || [];
  const byId = new Map(products.map((p) => [String(p.id), p]));
  const brandById = new Map(brands.map((b) => [String(b.id), b]));
  const imgCache = new Map();
  const today = new Date().toISOString().slice(0, 10);

  const tkImg = (p) => localImageDataUri(dataDir, p?.cover_file, imgCache) || p?.cover_url || '';

  // 按梯队分组展示（第一梯队：矩阵入选名单；第二梯队：观察池/备选/配额落选带语言；第三梯队：其余高成交带语言潜力款）
  const activeRows = mRows.filter((r) => r.status !== 'dropped');
  const tier1 = activeRows.filter((r) => r.status === 'candidate')
    .sort((a, b) => (a.fallback?.rank ?? 999) - (b.fallback?.rank ?? 999) || (b.langK || 0) - (a.langK || 0) || (b.gmv || 0) - (a.gmv || 0));
  const tier2 = activeRows.filter((r) => ['reserve', 'quota'].includes(r.status))
    .sort((a, b) => (b.langK || 0) - (a.langK || 0) || (b.gmv || 0) - (a.gmv || 0))
    .slice(0, 60);
  const tier12Ids = new Set([...tier1, ...tier2].map((r) => String(r.id)));
  const tier3 = activeRows.filter((r) => !tier12Ids.has(String(r.id)) && r.potential && (r.langK || 0) > 0)
    .sort((a, b) => (b.gmv || 0) - (a.gmv || 0))
    .slice(0, 48);

  // 图 1：人群 × 场景矩阵聚合；图 2：风格 × 场景矩阵聚合
  const agg2D = (rowKeys, colKeys, pickRow, pickCol) => {
    const map = new Map();
    let maxGmv = 1;
    for (const c of cells) {
      const rk = pickRow(c);
      const ck = pickCol(c);
      if (!rk || !ck) continue;
      const k = `${rk}|${ck}`;
      const cur = map.get(k) || { g: 0, h: 0, i: 0, cand: 0, opp: false, watch: false, brands: new Map() };
      cur.g += Number(c.G) || 0;
      cur.h += Number(c.H) || 0;
      cur.i += Number(c.I) || 0;
      cur.cand += Number(c.candidates) || 0;
      if (c.opportunity) cur.opp = true;
      if (c.watch) cur.watch = true;
      map.set(k, cur);
      if (cur.i > maxGmv) maxGmv = cur.i;
    }
    for (const r of activeRows) {
      const [cr, sc, st] = String(r.cell3 || '').split('|');
      const rk = pickRow({ crowd: cr, scene: sc, style: st });
      const ck = pickCol({ crowd: cr, scene: sc, style: st });
      const cur = map.get(`${rk}|${ck}`);
      const bn = r.lang?.best?.name || r.lang?.name || r.refBrand || '';
      if (cur && bn) cur.brands.set(bn, (cur.brands.get(bn) || 0) + 1);
    }
    const header = `<tr><th class="rh">${esc(rowKeys.label)} ＼ 场景</th>${colKeys.map((sc) => `<th><div class="vt">${verticalLabel(sc)}</div></th>`).join('')}</tr>`;
    const body = rowKeys.items.map(({ key, label }) => `<tr><th class="rh">${esc(label)}</th>${colKeys.map((sc) => {
      const cur = map.get(`${key}|${sc}`);
      if (!cur || !cur.g) return `<td class="na">·</td>`;
      const alpha = Math.max(0.08, Math.min(0.82, Math.sqrt(cur.i / maxGmv) * 0.8));
      const foc = cur.opp || cur.cand > 0 ? ' foc' : '';
      const topBrands = [...cur.brands.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
      const tip = `${label} × ${sc}\n过硬门 ${cur.g} 款 · 带语言 ${cur.h} 款 · 近30天 ${fmtMoney(cur.i)}${cur.cand ? ` · 名单入选 ${cur.cand} 款` : ''}`;
      return `<td class="${foc.trim()}" style="background:rgba(31,122,77,${alpha.toFixed(2)})" title="${esc(tip)}"><b>${cur.g}</b>${cur.cand ? `<div class="cand-badge">选${cur.cand}</div>` : ''}<div>${topBrands.map(([bn]) => `<span class="bc" title="${esc(bn)}">${esc(brandCode(bn))}</span>`).join('')}</div></td>`;
    }).join('')}</tr>`).join('');
    return `<div class="gw"><table class="grid">${header}${body}</table></div>`;
  };

  const crowdItems = CROWDS.map((c) => ({ key: c.key, label: c.key }));
  const styleItems = STYLES.map((s) => ({ key: s.code, label: `${s.code} ${s.name}` }));
  const gridCrowdHtml = agg2D({ label: '人群', items: crowdItems }, SCENES, (c) => c.crowd, (c) => c.scene);
  const gridStyleHtml = agg2D({ label: '风格', items: styleItems }, SCENES, (c) => c.style, (c) => c.scene);

  // 参考品牌命中汇总
  const brandHit = new Map();
  for (const r of activeRows) {
    const bid = r.refBrandId || r.lang?.best?.brandId || '';
    const b = bid ? brandById.get(bid) : null;
    const bn = b?.name || r.refBrand || r.lang?.best?.name || r.lang?.name || '';
    if (!bn) continue;
    const p = byId.get(String(r.id));
    const cur = brandHit.get(bn) || { name: bn, median: b?.medianPrice ?? null, total: 0, cand: 0, gmv: 0, prices: [] };
    cur.total += 1;
    if (r.status === 'candidate') cur.cand += 1;
    cur.gmv += Number(r.gmv || p?.gmv_30d || 0);
    if (p?.price > 0) cur.prices.push(Number(p.price));
    brandHit.set(bn, cur);
  }
  const brandHitRows = [...brandHit.values()].sort((a, b) => b.cand - a.cand || b.total - a.total || b.gmv - a.gmv);

  const aiNoteById = new Map((aiAnalysis?.itemNotes || []).map((x) => [String(x.id), x.note]));
  // 渲染左右双图对照卡 (.pair)
  const renderPairCard = (r, seq) => {
    const p = byId.get(String(r.id)) || {};
    const bid = r.refBrandId || r.lang?.best?.brandId || '';
    const b = bid ? brandById.get(bid) : null;
    const bp = pickBrandRefProduct(brandProductsById.get(bid), p);
    const leftSrc = tkImg(p);
    const rightSrc = bp?.imageUrl || '';
    const bName = b?.name || r.refBrand || r.lang?.best?.name || r.lang?.name || '参考品牌';
    const bPrice = bp?.price ?? b?.medianPrice ?? null;
    const gap = bPrice && p.price > 0 ? `${(Number(bPrice) / Number(p.price)).toFixed(1)}×` : '';
    const laneText = r.lane === 'durable' ? '持久款' : r.lane === 'momentum' ? '冲量新品' : '待核';
    const quotaTag = r.fallback ? `<span class="t o">兜底验证 #${r.fallback.rank}</span>`
      : r.quota ? `<span class="t g">${esc(r.quota)}位</span>`
      : r.status === 'reserve' ? '<span class="t y">格内备选</span>'
      : r.status === 'quota' ? '<span class="t y">配额观察</span>'
      : '<span class="t b">带语言潜力</span>';
    const [cr, sc, st] = String(r.cell3 || '').split('|');
    const stObj = STYLES.find((x) => x.code === st);
    const titleCn = p.cn_name || r.element || (p.title || '').slice(0, 46);
    const capLeft = `#${seq} · TikTok 在卖款 · ${titleCn} · ${fmtPrice(p.price)} · ID ${r.id}`;
    const capRight = `#${seq} · 品牌对照 · ${bName} · ${bp?.title || ''} ${bPrice ? `$${bPrice}` : ''}`;
    const bestLang = r.lang?.best || r.lang || null;
    return `<div class="pair">
      <div class="pi"><span class="lab">TikTok 在卖款</span>${leftSrc ? `<button type="button" class="zb" data-cap="${esc(capLeft)}"><img src="${esc(leftSrc)}" alt="${esc(titleCn)}"><span class="zi">放大</span></button>` : '<div class="noimg">暂无本地主图</div>'}</div>
      <div class="pi"><span class="lab2">${esc(bName)}${bPrice ? ` · $${Math.round(bPrice)}` : ''}</span>${rightSrc ? `<button type="button" class="zb" data-cap="${esc(capRight)}"><img src="${esc(rightSrc)}" alt="${esc(bName)}"><span class="zi">放大</span></button>` : `<div class="noimg">${esc(bName)}<br><small>官网暂无对照图</small></div>`}</div>
      <div class="cb">
        <div class="no">#${seq} · ${esc(cr || '—')} × ${esc(sc || '—')} × ${esc(stObj ? `${st} ${stObj.name}` : (st || '—'))}</div>
        <div class="zh"><a href="${esc(p.url || `https://echotik.live/products/${r.id}`)}" target="_blank" rel="noreferrer">${esc(titleCn)}</a></div>
        <div class="en">${esc((p.title || '').slice(0, 90))}</div>
        <div class="pr">${fmtPrice(p.price)} <span class="oc">近30天 ${fmtMoney(r.gmv || p.gmv_30d)}</span>${gap ? `<span class="vs">价差 ${gap}</span>` : ''}</div>
        <div class="sh">店铺：${esc(p.shop || '—')} · 上架 ${r.listedDays != null ? `${r.listedDays} 天` : '未知'} · ${laneText}</div>
        <div class="cmp">
          命中 <b>${esc(bName)}</b>${bestLang?.score ? `（相似度 ${Number(bestLang.score).toFixed(2)}，lang_k=${r.langK || 0}）` : (r.langK ? `（lang_k=${r.langK}）` : '')}<br>
          ${r.element ? `设计元素：<b>${esc(r.element)}</b>` : ''}${bestLang?.elements?.length ? ` · <span class="up">${esc(bestLang.elements.slice(0, 5).join('、'))}</span>` : ''}
          ${r.reason ? `<div class="warn">${esc(r.reason)}</div>` : ''}
          ${aiNoteById.get(String(r.id)) ? `<div style="margin-top:4px;background:#eef8f2;color:#165b38;border-radius:4px;padding:3px 6px;font-size:11.5px"><b>AI 点评：</b>${esc(aiNoteById.get(String(r.id)))}</div>` : ''}
        </div>
        <div>${quotaTag}${r.langK ? `<span class="t g">lang_k ${r.langK}</span>` : ''}${p.creators ? `<span class="t b">${fmtNum(p.creators)} 达人</span>` : ''}</div>
        <div class="id">TK ID: ${esc(r.id)}</div>
      </div>
    </div>`;
  };

  // 已计算设计语言的品牌卡（按中位价降序）
  const langBrands = brands.filter((b) => b.language?.affinity && b.status !== 'excluded')
    .sort((a, b) => (Number(b.medianPrice) || 0) - (Number(a.medianPrice) || 0));

  const sortedCells = [...cells].sort((a, b) => (b.opportunity ? 1 : 0) - (a.opportunity ? 1 : 0) || (b.candidates || 0) - (a.candidates || 0) || (b.I || 0) - (a.I || 0));
  const dCut = sm.doorCut || {};

  const catName = String(project?.category || '服装').trim();
  const pMin = project?.params?.funnel?.priceMin ?? 25;
  const pMax = project?.params?.funnel?.priceMax ?? 50;
  const aiHtml = renderAiAnalysisHtml(aiAnalysis, { accent: '#1f7a4d', bg: '#f3faf6', border: '#bfe2ce' });
  const html = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(project.name)} · 第3步 格子矩阵与潜力款阶段报告</title>
<style>
body{font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;margin:0;background:#f6f5f2;color:#222;line-height:1.55}
.wrap{max-width:1680px;width:94%;margin:0 auto;padding:24px 0 70px}
h1{font-size:26px;margin:0 0 6px}h2.gh{font-size:20px;border-left:6px solid #1f7a4d;padding-left:10px;margin:28px 0 6px}
.why{color:#7c4a1e;margin:0 0 10px}.box{background:#fff;border-radius:10px;padding:16px 20px;margin:14px 0;box-shadow:0 1px 3px #0001}
table{border-collapse:collapse;width:100%;font-size:13px;background:#fff}th,td{border-bottom:1px solid #eee;padding:7px 8px;text-align:left;vertical-align:top}th{background:#faf9f6;font-weight:600}
td.n,th.n{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}td.na{color:#bbb;text-align:center}.sub{color:#666;font-size:12.5px}a{color:#2b6cb0;text-decoration:none}a:hover{text-decoration:underline}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;margin:14px 0}
.kpi{background:#fff;border-radius:10px;padding:12px 14px;box-shadow:0 1px 3px #0001;border-top:3px solid #1f7a4d}.kpi b{display:block;font-size:22px;color:#1f7a4d;font-variant-numeric:tabular-nums}.kpi span{font-size:12px;color:#666}
table.grid{border-collapse:collapse;font-size:11px;background:#fff;width:100%;table-layout:fixed}
table.grid th,table.grid td{border:1px solid #e5e5e5;padding:4px 2px;text-align:center;vertical-align:middle}
table.grid th.rh{text-align:right;white-space:nowrap;font-weight:600;background:#faf9f6;width:136px;padding-right:8px}
.vt{line-height:1.15;margin:auto;font-size:11.5px}table.grid td{height:68px}table.grid td b{font-size:13px;color:#111}
table.grid td.foc{outline:3px solid #d97706;outline-offset:-3px}
.bc{display:inline-block;background:#fff;border:1px solid #1f7a4d;color:#1f7a4d;border-radius:3px;font-size:10px;padding:0 3px;margin:1px}
.cand-badge{display:inline-block;background:#d97706;color:#fff;border-radius:3px;font-size:10px;padding:0 4px;margin:2px 0}
.gw{overflow-x:auto}
.pairs{display:grid;grid-template-columns:repeat(3,1fr);gap:14px}@media(max-width:1300px){.pairs{grid-template-columns:repeat(2,1fr)}}@media(max-width:760px){.pairs{grid-template-columns:1fr}}
.pair{border:1px solid #e5e5e5;border-radius:10px;overflow:hidden;background:#fff;display:grid;grid-template-columns:1fr 1fr}
.pair .pi{position:relative;background:#fafafa}.pair .pi+.pi{border-left:1px dashed #ccc;background:#fbf8f3}
.pair img{width:100%;height:260px;object-fit:contain;display:block}.pair .noimg{height:260px;display:flex;align-items:center;justify-content:center;flex-direction:column;color:#999;font-size:12px;text-align:center;padding:8px}
.lab,.lab2{position:absolute;top:6px;left:6px;font-size:11px;color:#fff;background:#111c;border-radius:4px;padding:2px 7px;z-index:2}.lab2{background:#7c4a1ecc}
.pair .cb{grid-column:1/3;padding:10px 12px 12px;font-size:12.5px}
.no{color:#888;font-size:11.5px}.zh{font-weight:700;font-size:14px;margin:2px 0}.zh a{color:#222}.en{color:#999;font-size:11px;margin:2px 0 5px;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.pr{font-weight:700;font-size:14.5px}.oc{font-weight:400;color:#2b6cb0;font-size:12px;margin-left:6px}.vs{font-weight:600;color:#7c4a1e;font-size:12px;margin-left:8px}
.sh,.id{color:#666;font-size:11.5px;margin-top:2px}.id{color:#aaa}
.cmp{background:#f6f5f2;border-radius:6px;padding:6px 9px;margin:6px 0;font-size:12px;line-height:1.55}.cmp .up{color:#7c4a1e}.cmp .warn{color:#b45309;margin-top:3px}
.t{display:inline-block;font-size:11px;border-radius:4px;padding:1px 6px;margin:4px 4px 0 0}
.t.r{background:#fde2e1;color:#b42318}.t.y{background:#fef3c7;color:#92400e}.t.g{background:#e6f4ea;color:#1f7a4d;font-weight:600}.t.b{background:#e0ecff;color:#1e40af}.t.o{background:#fde7cf;color:#9a4a00;font-weight:600}
.bgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:10px;margin-top:10px}
.bcard{border:1px solid #e5e5e5;border-radius:8px;padding:10px 12px;background:#fafaf8;font-size:12.5px}
details.part{margin:18px 0}details.part>summary.ps{cursor:pointer;list-style:none}details.part>summary.ps::-webkit-details-marker{display:none}
details.part>summary.ps h2{display:inline-block;margin:0}details.part>summary.ps h2::after{content:'  ▸ 点开';font-size:13px;color:#2b6cb0;font-weight:400}
details.part[open]>summary.ps h2::after{content:'  ▾ 收起'}summary.fs{cursor:pointer;color:#222}summary.fs::marker{color:#2b6cb0}
.tb{position:sticky;top:0;z-index:9;background:#f6f5f2;padding:8px 0;font-size:13px;border-bottom:1px solid #e6e4de;display:flex;gap:14px;flex-wrap:wrap;align-items:center}
.tb button{cursor:pointer;border:1px solid #d5d2c9;background:#fff;border-radius:6px;padding:4px 10px;font-size:12px;color:#2b6cb0}
.zb{position:relative;display:block;width:100%;padding:0;border:0;background:none;cursor:zoom-in}.zi{position:absolute;right:6px;bottom:6px;background:rgba(0,0,0,.55);color:#fff;font-size:11px;padding:1px 6px;border-radius:4px;pointer-events:none}
#lb{position:fixed;inset:0;z-index:999;background:rgba(10,14,12,.92);display:none;flex-direction:column;align-items:center;justify-content:center;padding:16px}
#lb.on{display:flex}#lb img{height:84vh;width:auto;max-width:94vw;object-fit:contain;background:#fff;border-radius:6px;cursor:zoom-in}#lb img.big{max-width:none;max-height:none;width:auto;cursor:zoom-out}
#lb .wrapimg{max-width:96vw;max-height:86vh;overflow:auto;display:flex;align-items:center;justify-content:center}#lb .cap{color:#eee;font-size:14px;margin-top:10px;text-align:center}
#lb button.x,#lb button.nv{position:absolute;background:rgba(255,255,255,.14);color:#fff;border:0;border-radius:999px;width:42px;height:42px;font-size:22px;cursor:pointer}
#lb button.x{top:14px;right:14px}#lb .pv{left:14px;top:50%}#lb .nx{right:14px;top:50%}
@media print{.tb{display:none}body{background:#fff}}
</style></head><body><div class="wrap">
<div class="tb">
  <span>报告分四部分，<b>点标题可展开 / 收起</b>，点击任意商品图可放大看细节。</span>
  <button type="button" onclick="document.querySelectorAll('details').forEach(d=>d.open=true)">全部展开</button>
  <button type="button" onclick="document.querySelectorAll('details.part').forEach(d=>d.open=false)">收起各部分</button>
  <button type="button" onclick="window.print()">打印 / 存 PDF</button>
</div>

<h1>第 3 步 · 格子矩阵与潜力款清单：${esc(project.name)}</h1>
<div class="sub">生成日期 ${today} · 矩阵版本 ${esc(matrix?.version || 'v1.2')} · 构建于 ${esc((matrix?.builtAt || '').slice(0, 16).replace('T', ' '))} · 样本 ${fmtNum(sm.total)} 款 TikTok 在卖商品 × ${langBrands.length} 个品牌设计语言 · 图片：左 TikTok 在卖款，右参考品牌官网对照</div>

<div class="kpis">
  <div class="kpi"><b>${fmtNum(sm.total)}</b><span>入库商品总数</span></div>
  <div class="kpi"><b>${fmtNum(sm.pool)}</b><span>过四道硬门（砍 ${fmtNum(sm.gateCut)}）</span></div>
  <div class="kpi"><b>${fmtNum(sm.lang)}</b><span>命中品牌设计语言（最高 lang_k=${fmtNum(sm.langKMax)}）</span></div>
  <div class="kpi"><b>${fmtNum(sm.occupied)} / ${fmtNum(sm.cells3 || 264)}</b><span>有款格子（机会格 ${fmtNum(sm.opportunities)} / 观察格 ${fmtNum(sm.watch)}）</span></div>
  <div class="kpi"><b>${fmtNum(sm.candidates)}</b><span>矩阵输出名单（正式 ${fmtNum(sm.formal || sm.fallbackFormal)} · 探索 ${fmtNum(sm.explore || sm.fallbackExplore)}）</span></div>
</div>
${aiHtml}

<details class="box" open style="border-left:5px solid #1f7a4d"><summary class="fs"><b>目标</b></summary>
把中高价${esc(catName)}品牌已验证的设计语言，落进「人群 × 场景 × 风格（264 格）」矩阵里，先在格上选战场、再回格内挑款；只砍三刀（硬门 → 格内择优 → 配额），把 <b>${fmtNum(sm.total)} 款</b> 聚焦到 <b>${fmtNum(sm.candidates)} 款</b>进入第 4 步验证前筛选。
</details>

<details class="box" open><summary class="fs"><b>核心结论</b></summary><ul>
<li><b>筛选链结论</b>：${fmtNum(sm.total)} 款入库 → 清洁后 ${fmtNum(sm.cleaned)} 款 → 过四道硬门 ${fmtNum(sm.pool)} 款（价格 ${fmtNum(dCut.price)} / 品类 ${fmtNum(dCut.category)} / 贴身 ${fmtNum(dCut.fit)} / 尺码 ${fmtNum(dCut.size)}）→ 落进 264 格 ${fmtNum(sm.placed)} 款 → 带品牌语言 ${fmtNum(sm.lang)} 款（潜力款 ${fmtNum(sm.potential)} 款）→ 最终名单 <b>${fmtNum(sm.candidates)} 款</b>。</li>
<li><b>主攻方向</b>：${(sm.directions || []).length ? esc(sm.directions.join('、')) : '待人工指定'}；赛道结构：持久款 ${fmtNum(sm.candidateLanes?.durable)} 款、冲量新品 ${fmtNum(sm.candidateLanes?.momentum)} 款。</li>
${sm.fallbackCandidates ? `<li><b>兜底验证说明</b>：本轮原 C4/C5 1.5 倍 Lift 条件下机会格为 0，系统按规则自动放行最接近阈值的 <b>${sm.fallbackCandidates} 款兜底验证款</b>进入第 4 步逐关核查（C4/C5 未改判，照常过当季/平替/需求/能拍/供应链）。</li>` : ''}
<li><b>合规红线</b>：品牌设计语言实际指向通用工艺（缩褶、泡泡袖、蕾丝、层叠摆等），只借廓形与工艺，绝不照搬品牌独有印花、刺绣或 Logo，标题和卖点严禁出现品牌名。</li>
</ul></details>

<details class="part" open><summary class="ps"><h2 class="gh">第一部分 · 潜力款与名单怎么筛出来的</h2></summary>
<details class="box" open><summary class="fs"><b>矩阵三刀漏斗（规则 ${esc(matrix?.version || 'v1.2')}）</b></summary>
<table class="fn">
<tr><th>环节</th><th>规则</th><th class="n">剩余</th><th>为什么这么做</th></tr>
<tr><td>起点</td><td>项目第 2 步筛选保留并打标的全部 TikTok 商品</td><td class="n">${fmtNum(sm.total)}</td><td class="why">统一口径进入矩阵</td></tr>
<tr><td>清洁去重</td><td>合并同图/同标题重复铺货，保留成交最高条</td><td class="n">${fmtNum(sm.cleaned)}</td><td class="why">避免铺货虚高格内款数 G 与同店占比</td></tr>
<tr><td>第一刀 · 硬门</td><td>价格 $${pMin}–${pMax}（砍 ${fmtNum(dCut.price)}）· 品类匹配「${esc(catName)}」（砍 ${fmtNum(dCut.category)}）· 版型/贴身门（砍 ${fmtNum(dCut.fit)}）· 尺码可读（砍 ${fmtNum(dCut.size)}）</td><td class="n"><b>${fmtNum(sm.pool)}</b></td><td class="why">跨境退货全损，价格不符、品类不符及高退货风险款在落格前直接剔除</td></tr>
<tr><td>全量落格 + 语言对照</td><td>落进 3 人群 × 11 场景 × 8 风格 = 264 格；计算命中中高价品牌设计语言数 lang_k</td><td class="n">${fmtNum(sm.placed)}（带语言 ${fmtNum(sm.lang)}）</td><td class="why">此步不砍款，所有款保留标签沉淀在库里</td></tr>
<tr><td>格级判定（C1–C6）</td><td>C1 款数≥10（${fmtNum(sm.checksPassed?.C1)}格过）· C2 集中度&lt;0.5（${fmtNum(sm.checksPassed?.C2)}）· C3 带语言≥3（${fmtNum(sm.checksPassed?.C3)}）· C4/C5 Lift≥1.5（${fmtNum(sm.checksPassed?.C4)}/${fmtNum(sm.checksPassed?.C5)}）· C6 潜力款≥1（${fmtNum(sm.checksPassed?.C6)}）</td><td class="n">机会格 ${fmtNum(sm.opportunities)} / 观察 ${fmtNum(sm.watch)}</td><td class="why">证明“带品牌语言”在该格里稳定跑赢大盘均值</td></tr>
<tr><td>第二/三刀 · 格内择优与配额</td><td>潜力款优先 → lang_k → 成交；方向 ≤3、同元素 ≤4、同店 ≤2；正式位（持久款）75% + 探索位（冲量新品）25%</td><td class="n"><b>${fmtNum(sm.candidates)}</b></td><td class="why">兼顾确定性与新品探索，控制单店/单元素集中风险</td></tr>
</table></details>

<details class="box"><summary class="fs"><b>附 · 本项目参考品牌设计语言卡（${langBrands.length} 个已计算品牌 · 点开）</b></summary>
<div class="bgrid">${langBrands.slice(0, 36).map((b) => `<div class="bcard">
  <div><b>${esc(b.name)}</b> <span class="t g">中位 $${Math.round(Number(b.medianPrice) || 0)}</span> <span class="t b">${fmtNum(b.language?.sampleCount)} 款</span></div>
  <div class="sub" style="margin-top:4px">${esc(b.languageSummary?.text || '已计算设计语言')}</div>
</div>`).join('')}</div>
</details>
</details>

<details class="part" open><summary class="ps"><h2 class="gh">第二部分 · 机会格子矩阵（人群×场景 / 风格×场景 / 格级读数）</h2></summary>
<details class="box" open><summary class="fs"><b>图 1 · 人群 × 场景 热度矩阵</b></summary>
<div class="sub" style="margin:6px 0">格内<b>数字</b>=过硬门款数；绿底越深=近 30 天 GMV 越高；<span class="bc">绿框短码</span>=主命中参考品牌；<b style="color:#d97706">橙色粗框</b>=机会格或有名单入选的格。</div>
${gridCrowdHtml}
</details>

<details class="box" open><summary class="fs"><b>图 2 · 风格（S1–S8）× 场景 热度矩阵</b></summary>
<div class="sub" style="margin:6px 0">按 8 大风格家族拆开，直观看到高成交风格与入选方向集中在哪里。</div>
${gridStyleHtml}
</details>

<details class="box"><summary class="fs"><b>格级读数与 C1–C6 判定总表（${sortedCells.length} 个有款格子 · 点开）</b></summary>
<div class="gw"><table>
<thead><tr><th>格子（人群 × 场景 × 风格）</th><th class="n">G 款数</th><th class="n">H 带语言</th><th class="n">I 近30天GMV</th><th class="n">L 单款均</th><th class="n">M 集中度</th><th class="n">C4 Lift</th><th class="n">C5 去顶</th><th>C1–C6 缺项</th><th class="n">名单入选</th></tr></thead>
<tbody>${sortedCells.map((c) => `<tr>
  <td><b>${esc(c.crowd)}</b> × ${esc(c.scene)} × ${esc(c.style)}</td>
  <td class="n">${fmtNum(c.G)}</td><td class="n">${fmtNum(c.H)}</td><td class="n">${fmtMoney(c.I)}</td><td class="n">${fmtMoney(c.L)}</td>
  <td class="n">${c.M != null ? `${Math.round(c.M * 100)}%` : '—'}</td>
  <td class="n">${c.lift != null ? `${Number(c.lift).toFixed(2)}×` : '—'}</td>
  <td class="n">${c.liftNoTop != null ? `${Number(c.liftNoTop).toFixed(2)}×` : '—'}</td>
  <td>${c.opportunity ? '<span class="t g">机会格</span>' : c.watch ? '<span class="t y">观察格</span>' : `<span class="sub">缺 ${esc((c.failed || []).join(' / ') || '—')}</span>`}</td>
  <td class="n">${c.candidates ? `<span class="t o">${c.candidates}</span>` : '0'}</td>
</tr>`).join('')}</tbody></table></div>
</details>

<details class="box"><summary class="fs"><b>参考品牌命中优先级汇总（${brandHitRows.length} 个品牌 · 点开）</b></summary>
<table><thead><tr><th>参考品牌</th><th class="n">官网正价中位</th><th class="n">命中总款数</th><th class="n">进名单款数</th><th class="n">关联 TK 近30天GMV</th><th class="n">关联 TK 均价</th></tr></thead>
<tbody>${brandHitRows.slice(0, 30).map((r) => {
  const avgP = r.prices.length ? r.prices.reduce((a, b) => a + b, 0) / r.prices.length : null;
  return `<tr><td><b>${esc(r.name)}</b></td><td class="n">${r.median ? `$${Math.round(r.median)}` : '—'}</td><td class="n">${r.total}</td><td class="n">${r.cand ? `<span class="t g">${r.cand}</span>` : '0'}</td><td class="n">${fmtMoney(r.gmv)}</td><td class="n">${fmtPrice(avgP)}</td></tr>`;
}).join('')}</tbody></table>
</details>
</details>

<details class="part" open><summary class="ps"><h2 class="gh">第三部分 · 候选与潜力款图文对照清单（左 TK 款 / 右品牌官网对照）</h2></summary>
<details class="box" open><summary class="fs"><b>第一梯队 · 矩阵名单入选款（${tier1.length} 款 · 进入第 4 步验证前筛选）</b></summary>
<div class="pairs" style="margin-top:10px">${tier1.map((r, idx) => renderPairCard(r, idx + 1)).join('') || '<p class="sub">暂无入选款</p>'}</div>
</details>
${tier2.length ? `<details class="box"><summary class="fs"><b>第二梯队 · 格内备选与配额观察款（${tier2.length} 款 · 名单不够时从这里补 · 点开）</b></summary>
<div class="pairs" style="margin-top:10px">${tier2.map((r, idx) => renderPairCard(r, idx + 1)).join('')}</div></details>` : ''}
${tier3.length ? `<details class="box"><summary class="fs"><b>第三梯队 · 其余高成交带品牌语言潜力款（展示前 ${tier3.length} 款 · 点开）</b></summary>
<div class="pairs" style="margin-top:10px">${tier3.map((r, idx) => renderPairCard(r, idx + 1)).join('')}</div></details>` : ''}
</details>

<details class="part"><summary class="ps"><h2 class="gh">第四部分 · 口径与局限</h2></summary>
<div class="box"><ul>
<li>本报告由后手跟款工作台按项目 <b>${esc(project.name)}</b> 实时矩阵数据生成，所有数字可与同页导出的 Excel 复核。</li>
<li>当前样本中有 <b>${fmtNum(sm.sizeUnverified)} 款</b> 尚未采集详情页评论规格，尺码门按“未核先放行”处理；采完详情页后重建矩阵会自动补核。</li>
<li>近 30 天成交额口径：${esc((sm.gmvBasis || ['30d']).join(' / '))}（若来自 7 天导出折算且处于大促期可能偏高）。</li>
<li>导出的 HTML 文件已内嵌本地 TK 主图，可离线直接发给选品/设计同事审阅。</li>
</ul></div>
</details>
${LIGHTBOX_HTML}
</div></body></html>`;

  return { html, stats: { total: sm.total || 0, pool: sm.pool || 0, candidates: tier1.length, cells: cells.length } };
}

export function buildStep3Xlsx({ project, matrix, products = [], brands = [] }) {
  const m = matrix?.data || {};
  const mRows = matrix?.rows || [];
  const cells = m.cells || [];
  const byId = new Map(products.map((p) => [String(p.id), p]));
  const brandById = new Map(brands.map((b) => [String(b.id), b]));

  const sheet1Headers = [
    '梯队/状态', '名单位', '商品ID', '商品标题', '店铺', '均价($)', '近30天GMV($)', '近30天销量', '达人数',
    '人群', '场景', '风格', '命中品牌数(lang_k)', '最像参考品牌', '官网中位价($)', '价差倍数', '设计元素', '赛道', '上架天数', '说明', 'EchoTik链接',
  ];
  const rankStatus = { candidate: 0, reserve: 1, quota: 2, pool: 3, idle: 4, out: 5, dropped: 6 };
  const sheet1Rows = [...mRows]
    .sort((a, b) => (rankStatus[a.status] ?? 9) - (rankStatus[b.status] ?? 9) || (b.langK || 0) - (a.langK || 0) || (b.gmv || 0) - (a.gmv || 0))
    .map((r) => {
      const p = byId.get(String(r.id)) || {};
      const [cr, sc, st] = String(r.cell3 || '').split('|');
      const b = r.refBrandId ? brandById.get(r.refBrandId) : null;
      const bName = b?.name || r.refBrand || r.lang?.best?.name || r.lang?.name || '';
      const bMed = b?.medianPrice ?? '';
      const gap = bMed && p.price > 0 ? Math.round((Number(bMed) / Number(p.price)) * 10) / 10 : '';
      return [
        r.fallback ? `兜底验证#${r.fallback.rank}` : (r.status || ''),
        r.quota || '',
        String(r.id || ''),
        p.cn_name || p.title || '',
        p.shop || '',
        p.price ?? '',
        r.gmv != null ? Math.round(r.gmv) : (p.gmv_30d ?? ''),
        p.sales_30d ?? '',
        p.creators ?? '',
        cr || '', sc || '', st || '',
        r.langK ?? 0,
        bName,
        bMed,
        gap,
        r.element || '',
        r.lane || '',
        r.listedDays ?? '',
        r.reason || '',
        p.url || `https://echotik.live/products/${r.id}`,
      ];
    });

  const sheet2Headers = ['人群', '场景', '风格', 'G 款数', 'H 带语言', 'I 近30天GMV($)', 'L 单款均($)', 'M 集中度', 'C4 Lift', 'C5 去顶Lift', '机会格', '观察格', '未过项', '名单入选'];
  const sheet2Rows = cells.map((c) => [
    c.crowd, c.scene, c.style, c.G, c.H, Math.round(c.I || 0), Math.round(c.L || 0),
    c.M != null ? Number(c.M.toFixed(3)) : '', c.lift != null ? Number(c.lift.toFixed(2)) : '', c.liftNoTop != null ? Number(c.liftNoTop.toFixed(2)) : '',
    c.opportunity ? '是' : '否', c.watch ? '是' : '否', (c.failed || []).join(' / '), c.candidates || 0,
  ]);

  const brandMap = new Map();
  for (const r of mRows.filter((x) => x.status !== 'dropped')) {
    const b = r.refBrandId ? brandById.get(r.refBrandId) : null;
    const bn = b?.name || r.refBrand || r.lang?.best?.name || r.lang?.name || '';
    if (!bn) continue;
    const cur = brandMap.get(bn) || { name: bn, median: b?.medianPrice ?? '', total: 0, cand: 0, gmv: 0 };
    cur.total += 1;
    if (r.status === 'candidate') cur.cand += 1;
    cur.gmv += Number(r.gmv || 0);
    brandMap.set(bn, cur);
  }
  const sheet3Rows = [...brandMap.values()].sort((a, b) => b.cand - a.cand || b.total - a.total)
    .map((x) => [x.name, x.median, x.total, x.cand, Math.round(x.gmv)]);

  return buildXlsx([
    { name: '1_候选与潜力款明细', headers: sheet1Headers, rows: sheet1Rows, widths: [14, 8, 22, 44, 18, 10, 14, 10, 10, 10, 14, 8, 12, 18, 12, 10, 18, 10, 10, 36, 42] },
    { name: '2_格子读数与C1-C6', headers: sheet2Headers, rows: sheet2Rows, widths: [10, 14, 8, 10, 10, 15, 13, 10, 10, 10, 8, 8, 18, 10] },
    { name: '3_参考品牌命中汇总', headers: ['参考品牌', '官网中位价($)', '命中款数', '进名单款数', '关联近30天GMV($)'], rows: sheet3Rows, widths: [24, 14, 12, 12, 18] },
  ]);
}

// ============================================================================
// 第四步 · 漏斗筛选与打样名单报告（HTML + Excel）
// ============================================================================
const ROUND_DOCS = {
  candidate: {
    what: '第 3 步矩阵硬门、格内择优与配额输出的候选名单（含正式位、探索位或兜底验证款）。',
    why: '先在 264 格里选对战场再挑款，避免在无品牌语言溢价的拥挤低价赛道里盲选。',
    how: '由步骤 3 矩阵规则 v1.2 自动产出；没进名单的款可在工作台第 1 轮人工放行。',
    who: '产品部',
  },
  language: {
    what: '记录每款命中了几个中高价品牌设计语言（lang_k）及最相似参考品牌。',
    why: '后续溶图和卖点文案需要明确的参照品牌与通用工艺元素。',
    how: '只记录不砍款，展示最像的品牌名称、相似度分值与命中判别元素。',
    who: '设计 / 产品部',
  },
  veto: {
    what: '当季判定与一票否决项：节日款、非当季款、结构性高退货风险款（含按品类开启的贴身/版型门）。',
    why: '前一层不过，后一层不看；赶不上旺季或高退货款不占打样名额。',
    how: '按标题/看图时间标签与否决规则自动筛出，可人工复核拉回。',
    who: '产品部',
  },
  dupe: {
    what: '平替成立度四项：价差倍数、设计驱动、品牌端验证、能改得更好。',
    why: '平替成立靠“贵的设计能便宜做出来，且能针对差评改进”。',
    how: '三项以上强记强，有弱项记弱，其余记中。',
    who: '产品部 / 设计',
  },
  demand: {
    what: '需求证据：季节（2–5 月走势）、成交结构（带货达人数）、持续性（上架时长与近30天动销）。',
    why: '排除单视频昙花一现或已过季的老款，验证真实可持续需求。',
    how: '综合月销、达人数与上架天数判强 / 中 / 弱；缺月销时自动标注。',
    who: '运营 / 产品部',
  },
  shootable: {
    what: 'TikTok 适配四项：3 秒可见卖点、场合说得清、有对比或动态感、不同身材宽容度。',
    why: 'TK 靠短视频出单，看不出卖点或挑身材的款转化低、退货高。',
    how: '三项以上强记强，需看图确认的款标记待人工复核。',
    who: '内容 / 视频部',
  },
  grade: {
    what: '综合分档：合并平替、需求、能拍三层结果，不使用加权总分。',
    why: '避免用某一项高分掩盖致命短板。',
    how: '三层全强 = 稳妥款；有一层中且无弱 = 可做款；其余回观察池。',
    who: '产品负责人',
  },
  supply: {
    what: '供应链四项审查：成本、工艺难度、特殊面料、上身效果（红 / 黄 / 绿灯）。',
    why: '定版打样前必须核实能以合理成本稳定做出品质。',
    how: '由供应链逐款亮灯，绿灯定案，红灯一票否决。',
    who: '供应链部门',
  },
};

const gradeTagCls = (g) => (g === '强' || g === '稳妥款' ? 'a' : g === '中' || g === '可做款' ? 'b' : g === '弱' ? 'x' : '');

export function buildStep4FunnelReport({
  project, matrix, funnelRows = [], summary, selections = [], products = [], brands = [], brandProductsById = new Map(), brandId = MATRIX_BRAND, dataDir = '', aiAnalysis = null,
}) {
  const byId = new Map(products.map((p) => [String(p.id), p]));
  const brandById = new Map(brands.map((b) => [String(b.id), b]));
  const selByPid = new Map(selections.map((s) => [String(s.productId), s]));
  const imgCache = new Map();
  const today = new Date().toISOString().slice(0, 10);
  const tkImg = (p) => localImageDataUri(dataDir, p?.cover_file, imgCache) || p?.cover_url || '';

  const rounds = summary?.rounds || [];
  const totalIn = summary?.total || funnelRows.length || 0;
  const isMatrix = brandId === MATRIX_BRAND;
  const activeBrand = !isMatrix ? brandById.get(brandId) : null;

  // 进入打样/待供应链审查的最终名单（按稳妥 > 可做 > 待审 > 保留排序）
  const keptDest = new Set(['稳妥款', '可做款', '待供应链审查', '保留']);
  const shortlist = funnelRows
    .filter((r) => keptDest.has(r.destination) || selByPid.has(String(r.productId)))
    .sort((a, b) => {
      const sa = selByPid.get(String(a.productId))?.styleCode || 'ZZZ';
      const sb = selByPid.get(String(b.productId))?.styleCode || 'ZZZ';
      return sa.localeCompare(sb) || (b.matrix?.gmv || b.product?.gmv_30d || 0) - (a.matrix?.gmv || a.product?.gmv_30d || 0);
    });

  // 统计覆盖情况
  const withMonthly = shortlist.filter((r) => Object.keys(r.product?.monthly || {}).length > 0).length;
  const withReviews = shortlist.filter((r) => (r.product?.reviewStats?.total || 0) > 0).length;
  const withSupply = shortlist.filter((r) => {
    const sr = (r.rounds || []).find((x) => x.key === 'supply');
    return sr && Object.keys(sr.checks || {}).length >= 4;
  }).length;

  // 漏斗条渲染
  const funnelBarsHtml = [
    `<div class="fr"><div class="fl">起点</div><div class="fb"><div class="bar" style="width:100%"><b>${fmtNum(totalIn)}</b></div></div><div class="fd">本项目进入第 4 步漏斗的全部商品</div></div>`,
    ...rounds.map((rd) => {
      const remain = rd.passed + (rd.pending || 0);
      const drop = (rd.failed || 0) + (rd.pooled || 0);
      const pct = totalIn > 0 ? Math.max(8, Math.round((remain / totalIn) * 100)) : 8;
      const doc = ROUND_DOCS[rd.key] || {};
      return `<div class="fr"><div class="fl"><a href="#s${rd.no}">第 ${rd.no} 轮</a></div><div class="fb"><div class="bar" style="width:${pct}%"><b>${fmtNum(remain)}</b></div></div><div class="fd">${drop ? `<span class="dl">−${drop}</span>` : '<span class="dl" style="color:var(--muted)">−0</span>'} <b>${esc(rd.name)}</b>：${esc(doc.what || '')}${rd.pending ? `（当前待人工/待审查 ${rd.pending} 款）` : ''}</div></div>`;
    }),
    `<div class="fr"><div class="fl"><a href="#s9">打样名单</a></div><div class="fb"><div class="bar" style="width:${totalIn > 0 ? Math.max(7, Math.round((shortlist.length / totalIn) * 100)) : 7}%"><b>${shortlist.length}</b></div></div><div class="fd">最终进入打样/待供应链审查的精选款（其中已编款号入打样名单 ${selections.length} 款）</div></div>`,
  ].join('');

  // 逐轮详情与出局款表
  const roundSectionsHtml = rounds.map((rd) => {
    const doc = ROUND_DOCS[rd.key] || { what: rd.name, why: '按方法论逐层把关', how: '系统判定 + 人工复核', who: '产品部' };
    const droppedHere = funnelRows.filter((row) => {
      const step = (row.rounds || []).find((x) => x.key === rd.key);
      return step && (step.result === 'fail' || step.result === 'pool');
    });
    const shownDrops = droppedHere.slice(0, 60);
    const remain = rd.passed + (rd.pending || 0);
    return `<section id="s${rd.no}"><h2>第 ${rd.no} 轮 · ${esc(rd.name)}</h2>
      <div class="rd">
        <div><b>这一轮看什么</b>${esc(doc.what)}</div>
        <div><b>为什么这样筛</b>${esc(doc.why)}</div>
        <div><b>怎么判、用什么数据</b>${esc(doc.how)}</div>
        <div><b>谁复核</b>${esc(doc.who)}</div>
      </div>
      <div class="res"><span class="big">${fmtNum(rd.entered)} → ${fmtNum(remain)}</span><span>过 ${fmtNum(rd.passed)} 款${rd.failed ? ` · 出局 ${fmtNum(rd.failed)} 款` : ''}${rd.pooled ? ` · 回观察池 ${fmtNum(rd.pooled)} 款` : ''}${rd.pending ? ` · 待审查 ${fmtNum(rd.pending)} 款` : ''}</span></div>
      ${droppedHere.length ? `<details><summary>本轮出局 / 回池明细（共 ${droppedHere.length} 款${droppedHere.length > shownDrops.length ? `，展示前 ${shownDrops.length} 款，完整明细见导出 Excel` : ''}）</summary>
        <div class="tw"><table><thead><tr><th>主图</th><th>商品</th><th>均价 / 近30天</th><th>结果</th><th>原因</th></tr></thead><tbody>
        ${shownDrops.map((row) => {
          const p = row.product || byId.get(String(row.productId)) || {};
          const stp = (row.rounds || []).find((x) => x.key === rd.key) || {};
          const src = tkImg(p);
          return `<tr>
            <td class="im">${src ? `<button type="button" class="zb" data-cap="${esc(p.cn_name || p.title || row.productId)}"><img src="${esc(src)}" alt=""></button>` : '—'}</td>
            <td><b><a href="${esc(p.url || `https://echotik.live/products/${row.productId}`)}" target="_blank" rel="noreferrer">${esc((p.cn_name || p.title || row.productId).slice(0, 56))}</a></b><div class="m">${esc(p.shop || '')} · ID ${esc(row.productId)}</div></td>
            <td class="m">${fmtPrice(p.price)}<br>${fmtMoney(row.matrix?.gmv || p.gmv_30d)}</td>
            <td><span class="tag ${stp.result === 'pool' ? 'b' : 'x'}">${stp.result === 'pool' ? '观察池' : '出局'}</span></td>
            <td class="m">${esc(stp.reason || row.reason || '')}</td>
          </tr>`;
        }).join('')}
        </tbody></table></div></details>` : '<p class="m">本轮无出局款。</p>'}
    </section>`;
  }).join('');

  // 打样名单汇总表 + 每款详细三栏双图大卡
  const getRound = (row, key) => (row.rounds || []).find((x) => x.key === key) || {};
  const renderChecks = (checks = {}) => Object.entries(checks).map(([k, v]) => {
    const g = typeof v === 'object' ? (v.grade || v.result || '') : String(v || '');
    const det = typeof v === 'object' ? (v.detail || v.note || '') : '';
    return `<div class="m">${esc(k)} <span class="tag ${gradeTagCls(g)}">${esc(g || '待补')}</span> ${esc(det)}</div>`;
  }).join('') || '<div class="m">暂无分项明细</div>';

  const summaryTableRows = shortlist.map((row, idx) => {
    const p = row.product || byId.get(String(row.productId)) || {};
    const sel = selByPid.get(String(row.productId));
    const mx = row.matrix || {};
    const rDupe = getRound(row, 'dupe');
    const rDem = getRound(row, 'demand');
    const rShoot = getRound(row, 'shootable');
    const rGrade = getRound(row, 'grade');
    const rSup = getRound(row, 'supply');
    const clsName = rGrade.grade || (row.destination === '待供应链审查' ? '候选' : row.destination) || '候选';
    const src = tkImg(p);
    const flags = [];
    if (mx.fallback) flags.push('兜底验证');
    if (mx.quota === '探索') flags.push('探索位');
    if (!Object.keys(p.monthly || {}).length) flags.push('缺月销');
    if (!(p.reviewStats?.total > 0)) flags.push('缺评论');
    return `<tr>
      <td><b>${esc(sel?.styleCode || `#${idx + 1}`)}</b><div class="sub">${esc(p.grid?.style || '—')}</div></td>
      <td class="im">${src ? `<button type="button" class="zb" data-cap="${esc(`${sel?.styleCode || `#${idx + 1}`} · ${p.cn_name || p.title}`)}"><img src="${esc(src)}" alt=""></button>` : '—'}</td>
      <td><b><a href="#card-${esc(row.productId)}">${esc((p.cn_name || p.title || row.productId).slice(0, 52))}</a></b><div class="sub">${esc(p.shop || '')} · 近30天 ${fmtMoney(mx.gmv || p.gmv_30d)}</div></td>
      <td class="m">${fmtPrice(p.price)}</td>
      <td><span class="cls ${esc(clsName)}">${esc(clsName)}</span><div class="sub">${esc(row.destination)}</div></td>
      <td class="m">${esc(mx.element || p.grid?.scene || '—')}<div class="sub">${esc(mx.refBrand || mx.lang?.name || '')}</div></td>
      <td><span class="tag ${gradeTagCls(rDupe.grade)}">${esc(rDupe.grade || '—')}</span></td>
      <td><span class="tag ${gradeTagCls(rDem.grade)}">${esc(rDem.grade || '—')}</span></td>
      <td><span class="tag ${gradeTagCls(rShoot.grade)}">${esc(rShoot.grade || '—')}</span></td>
      <td><span class="tag ${rSup.result === 'pass' ? 'a' : 'x'}">${rSup.result === 'pass' ? '绿' : '黄·待审'}</span></td>
      <td class="m">${esc(flags.join(' · ') || '—')}</td>
    </tr>`;
  }).join('');

  const aiNote4 = new Map((aiAnalysis?.itemNotes || []).map((x) => [String(x.id), x.note]));
  const detailCardsHtml = shortlist.map((row, idx) => {
    const p = row.product || byId.get(String(row.productId)) || {};
    const sel = selByPid.get(String(row.productId));
    const mx = row.matrix || {};
    const bid = mx.refBrandId || (isMatrix ? '' : brandId);
    const b = bid ? brandById.get(bid) : null;
    const bp = pickBrandRefProduct(brandProductsById.get(bid), p);
    const bName = b?.name || mx.refBrand || mx.lang?.name || '参考品牌';
    const rDupe = getRound(row, 'dupe');
    const rDem = getRound(row, 'demand');
    const rShoot = getRound(row, 'shootable');
    const rGrade = getRound(row, 'grade');
    const rSup = getRound(row, 'supply');
    const clsName = rGrade.grade || '候选';
    const leftSrc = tkImg(p);
    const rightSrc = bp?.imageUrl || '';
    const flags = [];
    if (mx.fallback) flags.push(`兜底验证 #${mx.fallback.rank}（所在格未过 C4/C5）`);
    if (mx.gate?.sizeUnverified) flags.push('尺码规格未采评论核验');
    if (!Object.keys(p.monthly || {}).length) flags.push('缺 2–5 月逐月销量');
    if (b?.name) flags.push(`合规提醒：参考 ${b.name} 仅借廓形与通用工艺，印花/细节须原创`);
    const codeLabel = sel?.styleCode ? `${sel.styleCode} · ` : `第 ${idx + 1} 款 · `;
    return `<div class="card" id="card-${esc(row.productId)}">
      <div class="imgs">
        <figure>${leftSrc ? `<button type="button" class="zb" data-cap="${esc(`${codeLabel}TikTok 在卖款 · ${p.cn_name || p.title}`)}"><img src="${esc(leftSrc)}" alt="TikTok 在卖款"><span class="zi">点击放大</span></button>` : '<div class="note">暂无主图</div>'}<figcaption>TikTok 在卖款 · ${fmtPrice(p.price)}</figcaption></figure>
        <figure>${rightSrc ? `<button type="button" class="zb" data-cap="${esc(`${codeLabel}品牌对照 · ${bName} · ${bp?.title || ''} ${bp?.price ? `$${bp.price}` : ''}`)}"><img src="${esc(rightSrc)}" alt="品牌对照图"><span class="zi">点击放大</span></button>` : `<div class="note" style="height:200px;display:flex;align-items:center;justify-content:center">${esc(bName)}<br>官网暂无对照图</div>`}<figcaption>${esc(bName)}${bp?.title ? ` · ${esc(bp.title.slice(0, 38))}` : ''}${bp?.price ? ` $${Math.round(bp.price)}` : (b?.medianPrice ? ` · 中位 $${Math.round(b.medianPrice)}` : '')}</figcaption></figure>
      </div>
      <div class="body">
        <div class="hd"><span class="cls ${esc(clsName)}">${esc(clsName)}</span> <b>${esc(sel?.styleCode || `#${idx + 1}`)} · ${esc((p.cn_name || p.title || row.productId).slice(0, 68))}</b> <span class="sub">${esc(row.destination)}</span></div>
        <div class="m">均价 ${fmtPrice(p.price)} · 近 30 天 ${fmtMoney(mx.gmv || p.gmv_30d)}（${fmtNum(p.sales_30d)} 件）· 达人 ${fmtNum(p.creators)} · 店铺 ${esc(p.shop || '—')} · <a href="${esc(p.url || `https://echotik.live/products/${row.productId}`)}" target="_blank" rel="noreferrer">TK ID ${esc(row.productId)}</a></div>
        <div class="m">参考 <b>${esc(bName)}</b>${mx.langK ? `（lang_k=${mx.langK}）` : ''} · 设计元素「${esc(mx.element || '—')}」 · ${esc(p.grid?.crowd || '—')} × ${esc(p.grid?.scene || '—')} × ${esc(p.grid?.styleName || p.grid?.style || '—')}</div>
        ${mx.quota === '探索' ? '<div class="explore">探索位（冲量新品）：90 天内上架且近 30 天起量，首测 30 天验证持久性</div>' : ''}
        <div>${flags.map((f) => `<span class="flag">${esc(f)}</span>`).join('')}</div>
        <div class="grid3">
          <div><div class="lh">平替成立度 <span class="tag ${gradeTagCls(rDupe.grade)}">${esc(rDupe.grade || '—')}</span></div>${renderChecks(rDupe.checks)}</div>
          <div><div class="lh">需求证据 <span class="tag ${gradeTagCls(rDem.grade)}">${esc(rDem.grade || '—')}</span></div>${renderChecks(rDem.checks)}</div>
          <div><div class="lh">TikTok 适配 <span class="tag ${gradeTagCls(rShoot.grade)}">${esc(rShoot.grade || '—')}</span></div>${renderChecks(rShoot.checks)}</div>
        </div>
        <div class="fix"><b>供应链审查（第 8 轮）</b>：${esc(rSup.reason || '待供应链审查')} · ${Object.keys(rSup.checks || {}).length ? Object.entries(rSup.checks).map(([k, v]) => `${esc(k)}=${esc(v?.result || v)}`).join(' / ') : '成本 / 工艺难度 / 特殊面料 / 上身效果 4 项待填'}</div>
        ${aiNote4.get(String(row.productId)) ? `<div style="margin-top:6px;background:#e8f2f6;color:#164a60;border-radius:6px;padding:5px 9px;font-size:12.5px"><b>AI 评审意见：</b>${esc(aiNote4.get(String(row.productId)))}</div>` : ''}
      </div>
    </div>`;
  }).join('');

  const destChips = Object.entries(summary?.destinations || {}).map(([k, v]) => `<div><b>${fmtNum(v)}</b><span>${esc(k)}</span></div>`).join('');

  const catName = String(project?.category || '服装').trim();
  const pMin = project?.params?.funnel?.priceMin ?? 25;
  const pMax = project?.params?.funnel?.priceMax ?? 50;
  const aiHtml = renderAiAnalysisHtml(aiAnalysis, { accent: '#1f7a4d', bg: '#f3faf6', border: '#bfe2ce' });
  const html = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(project.name)} · 第4步精选：漏斗筛选与打样名单</title>
<style>
:root{color-scheme:light;--page:#f2f4f2;--panel:#fcfcfb;--panel-2:#eef1ef;--ink:#16232b;--ink-2:#4b5860;--muted:#7f8a8a;--line:#d9ded9;--line-2:#c3cac4;--accent:#1f5a74;--accent-tint:#e2edf1;--s1:#2a78d6;--s2:#eb6834;--s3:#1baf7a;--warn-bg:#fbf1dc;--warn-ink:#6b4a05}
@media (prefers-color-scheme:dark){:root{color-scheme:dark;--page:#111614;--panel:#1a1f1d;--panel-2:#222826;--ink:#eceeea;--ink-2:#bcc3be;--muted:#8a928e;--line:#2e3532;--line-2:#3c4440;--accent:#7fb6cf;--accent-tint:#1d3440;--warn-bg:#3a2f16;--warn-ink:#f1d48f}}
*{box-sizing:border-box}body{margin:0;background:var(--page);color:var(--ink);font-family:"PingFang SC","Hiragino Sans GB","Microsoft YaHei","Noto Sans SC",system-ui,sans-serif;font-size:15px;line-height:1.7}
h1,h2,h3{font-family:"Songti SC","Noto Serif SC",serif;font-weight:600;line-height:1.35;margin:0}
h1{font-size:clamp(24px,3.2vw,32px)}h2{font-size:22px;margin:0 0 8px}h3{font-size:17px;margin:24px 0 6px}
p{margin:0 0 10px;max-width:56em}ul{margin:4px 0 10px;padding-left:1.3em}a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
.wrap{max-width:1260px;margin:0 auto;padding:28px 22px 80px}
header{padding-bottom:18px;border-bottom:1px solid var(--line)}.subt{color:var(--ink-2);font-size:15.5px;margin:8px 0 12px}
dl.meta{display:grid;grid-template-columns:auto 1fr;gap:3px 16px;margin:0;font-size:13.5px;max-width:980px}dl.meta dt{color:var(--muted)}dl.meta dd{margin:0}
nav{display:flex;flex-wrap:wrap;gap:8px;margin-top:14px;font-size:13px;align-items:center}nav a,nav button{padding:3px 11px;border:1px solid var(--line-2);border-radius:999px;color:var(--ink-2);background:var(--panel);cursor:pointer;font-size:13px}
section{padding:30px 0 4px;border-top:1px solid var(--line);margin-top:22px}.intro{color:var(--ink-2)}
.kpi{display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:10px;margin:14px 0}
.kpi div{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:10px 14px}.kpi b{display:block;font-size:23px;color:var(--accent)}.kpi span{font-size:13px;color:var(--ink-2)}
.tw{overflow-x:auto;margin:10px 0 14px;border:1px solid var(--line);border-radius:12px;background:var(--panel)}
table{border-collapse:collapse;width:100%;font-size:13px;line-height:1.55}th,td{text-align:left;vertical-align:top;padding:7px 9px;border-bottom:1px solid var(--line)}th{background:var(--panel-2);color:var(--ink-2);font-weight:600;white-space:nowrap}
td.im img{width:60px;height:74px;object-fit:cover;border-radius:6px;display:block}
.tag{display:inline-block;font-size:12px;padding:0 7px;border-radius:5px;border:1px solid var(--line-2);color:var(--ink-2);white-space:nowrap}
.tag.a{border-color:var(--s3);color:var(--ink)}.tag.b{border-color:var(--s1);color:var(--ink)}.tag.x{border-color:var(--s2);background:var(--warn-bg);color:var(--ink)}
.cls{display:inline-block;font-size:12px;padding:1px 8px;border-radius:5px;color:#fff;white-space:nowrap;background:#64748b}
.cls.稳妥款{background:#1f7a4d}.cls.可做款{background:#2a6fb8}.cls.探索款{background:#8a5cc2}.cls.候选{background:#888}
.card{display:flex;gap:14px;background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:12px;margin:12px 0;flex-wrap:wrap}
.imgs{display:flex;gap:8px;flex:none}.imgs figure{margin:0;width:210px}.imgs img{width:210px;height:265px;object-fit:contain;border-radius:8px;display:block;background:#f4f4f2}
figcaption{font-size:11px;color:var(--muted);line-height:1.35;margin-top:3px}
.body{flex:1;min-width:460px}.hd b{font-size:16px}.sub{color:var(--muted);font-size:12px}.m{font-size:12.6px;color:var(--ink-2)}
.grid3{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-top:8px}.grid3>div{background:var(--panel-2);border-radius:8px;padding:8px 10px}.lh{font-weight:600;font-size:13px;margin-bottom:4px}
.flag{background:var(--warn-bg);color:var(--warn-ink);border-radius:5px;padding:2px 8px;margin:3px 6px 3px 0;font-size:12px;display:inline-block}
.explore{background:#efe7f8;color:#4b2a73;border-radius:5px;padding:3px 8px;margin:4px 0;font-size:12.5px}
.fix{margin-top:8px;font-size:12.6px;border-top:1px dashed var(--line-2);padding-top:6px}
.note{background:var(--panel-2);border-radius:10px;padding:10px 14px;font-size:13.3px;color:var(--ink-2);margin:10px 0}.warn{background:var(--warn-bg);color:var(--warn-ink)}
details>summary{cursor:pointer;color:var(--accent);margin:6px 0}
.funnel{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:16px 18px;margin:14px 0}
.fr{display:grid;grid-template-columns:68px minmax(0,1fr) minmax(0,1.25fr);gap:12px;align-items:center;padding:6px 0;border-bottom:1px dashed var(--line)}
.fr:last-child{border-bottom:0}.fl{font-size:13px;color:var(--ink-2);white-space:nowrap}.fl a{font-weight:600}
.fb{display:flex;justify-content:center}.bar{background:var(--accent);color:#fff;border-radius:6px;height:30px;display:flex;align-items:center;justify-content:center;min-width:44px;font-size:15px}
.fr:last-child .bar{background:#1f7a4d}.fd{font-size:13px;color:var(--ink-2);line-height:1.45}.dl{display:inline-block;color:#b4441a;font-weight:600;margin-right:4px;font-variant-numeric:tabular-nums}
.rd{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;margin:10px 0}.rd>div{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:9px 12px;font-size:13px}.rd b{display:block;font-size:12px;color:var(--muted);margin-bottom:2px}
.res{display:flex;align-items:center;gap:10px;background:var(--accent-tint);border-radius:10px;padding:8px 14px;margin:8px 0 6px;font-size:14px}.res .big{font-size:21px;font-weight:700;color:var(--accent)}
.zb{position:relative;display:block;padding:0;border:0;background:none;cursor:zoom-in;border-radius:8px;overflow:hidden}.zi{position:absolute;right:6px;bottom:6px;background:rgba(0,0,0,.55);color:#fff;font-size:11px;padding:1px 6px;border-radius:4px;pointer-events:none}
#lb{position:fixed;inset:0;z-index:999;background:rgba(10,14,12,.92);display:none;flex-direction:column;align-items:center;justify-content:center;padding:16px}
#lb.on{display:flex}#lb img{height:84vh;width:auto;max-width:94vw;object-fit:contain;background:#fff;border-radius:6px;cursor:zoom-in}#lb img.big{max-width:none;max-height:none;width:auto;cursor:zoom-out}
#lb .wrapimg{max-width:96vw;max-height:86vh;overflow:auto;display:flex;align-items:center;justify-content:center}#lb .cap{color:#eee;font-size:14px;margin-top:10px;text-align:center}
#lb button.x,#lb button.nv{position:absolute;background:rgba(255,255,255,.14);color:#fff;border:0;border-radius:999px;width:44px;height:44px;font-size:22px;cursor:pointer}
#lb button.x{top:14px;right:14px}#lb .pv{left:14px;top:50%}#lb .nx{right:14px;top:50%}
@media (max-width:900px){.grid3{grid-template-columns:1fr}.body{min-width:0}.rd{grid-template-columns:1fr 1fr}.fr{grid-template-columns:56px 1fr}.fd{grid-column:1/-1}}
@media print{nav{display:none}body{background:#fff}.card{break-inside:avoid}}
</style></head><body><div class="wrap">
<header>
  <h1>平替选品 · 第 4 步精选：${fmtNum(totalIn)} 款怎么一轮轮筛到 ${shortlist.length} 款打样（${esc(project.name)}）</h1>
  <p class="subt">${isMatrix ? '按矩阵版筛选规则 v1.2 + 方法论逐轮把关' : `旧漏斗对照 · 参照品牌 ${esc(activeBrand?.name || brandId)}`}，每一轮写清楚看什么、为什么这样筛、怎么判、剩多少、谁出局</p>
  <dl class="meta">
    <dt>生成日期</dt><dd>${today}（供选品复核与打样评审会使用）</dd>
    <dt>输入规模</dt><dd>${fmtNum(totalIn)} 款商品 → 最终进入打样/待供应链审查 <b>${shortlist.length} 款</b>（已加入打样名单 ${selections.length} 款）</dd>
    <dt>数据覆盖</dt><dd>精选款中：有逐月销量 ${withMonthly}/${shortlist.length} 款 · 有低星评论 ${withReviews}/${shortlist.length} 款 · 已填供应链四项 ${withSupply}/${shortlist.length} 款</dd>
    <dt>还缺的项</dt><dd>${withSupply < shortlist.length ? '供应链红黄绿灯与到岸成本、' : ''}${withMonthly < shortlist.length ? '2–5 月逐月销量、' : ''}第 5 步竞品 366 天总销售额核验与 C_max 算价（见第 10 节）</dd>
  </dl>
  <nav>
    <a href="#s0">漏斗总览</a>
    ${rounds.map((r) => `<a href="#s${r.no}">第 ${r.no} 轮</a>`).join('')}
    <a href="#s9">打样名单（${shortlist.length}）</a>
    <a href="#s10">交各部门</a>
    <a href="#s11">口径</a>
    <button type="button" onclick="window.print()">打印 / 存 PDF</button>
  </nav>
</header>

<section id="s0"><h2>漏斗总览</h2>
  ${renderAiAnalysisHtml(aiAnalysis, { accent: '#1f5a74', bg: '#eff6f8', border: '#bfd5de' })}
  <p class="intro">按「矩阵名单 → 品牌语言 → 当季否决 → 平替成立度 → 需求证据 → 能拍出来 → 综合分档 → 供应链审查」逐轮推进，前一层不过、后一层不看；每层只打强、中、弱，不算加权总分。点左侧轮次可直达该轮详情与出局款。</p>
  <div class="kpi">${destChips}</div>
  <div class="funnel">${funnelBarsHtml}</div>
</section>

${roundSectionsHtml}

<section id="s9"><h2>打样名单与逐款评估（${shortlist.length} 款）</h2>
  <p class="intro">先看一屏总表，再看下方每款的左右双图（左 TK 在卖款 / 右参考品牌官网款）与三栏分项评级；任意图片点击可放大。</p>
  <div class="tw"><table>
    <thead><tr><th>款号/风格</th><th>主图</th><th>商品</th><th>均价</th><th>结论</th><th>设计元素/参照</th><th>平替</th><th>需求</th><th>适配</th><th>供应链</th><th>提醒</th></tr></thead>
    <tbody>${summaryTableRows || '<tr><td colspan="11">暂无入选打样款</td></tr>'}</tbody>
  </table></div>
  <h3>逐款图文评估卡（点击图片放大）</h3>
  ${detailCardsHtml || '<p class="note">暂无精选卡片</p>'}
</section>

<section id="s10"><h2>交各部门待补项（评审会前）</h2>
  <div class="tw"><table>
    <thead><tr><th>部门</th><th>要补的项</th><th>影响哪一轮</th><th>当前状态</th></tr></thead>
    <tbody>
      <tr><td><b>供应链</b></td><td>对 ${shortlist.length} 款逐款找工厂、核出厂价与工艺/面料/上身效果，亮红黄绿灯</td><td>第 8 轮（红灯出局、绿灯定版）</td><td>已完成 ${withSupply}/${shortlist.length} 款</td></tr>
      <tr><td><b>产品部 / 选品</b></td><td>跑第 5 步竞品 366 天总销售额核验与 C_max / P001 算价，核验同款拥挤度</td><td>定价与 Go/No-Go</td><td>前往第 5 步「竞品与定价」</td></tr>
      <tr><td><b>设计 / 合规</b></td><td>复核带品牌独有印花的款：只借廓形和通用工艺，印花与版型细节原创改款</td><td>第 7 步溶图前</td><td>见每张卡片黄色合规提醒</td></tr>
      <tr><td><b>运营 / 内容</b></td><td>补齐缺月销/缺评论款的 2–5 月走势与差评痛点，确认 3 秒视频卖点与达人铺量可行性</td><td>第 5 / 6 轮</td><td>月销 ${withMonthly}/${shortlist.length} · 评论 ${withReviews}/${shortlist.length}</td></tr>
    </tbody>
  </table></div>
</section>

<section id="s11"><h2>口径与局限</h2>
  <div class="note"><ul>
    <li>本报告由后手跟款工作台按项目 <b>${esc(project.name)}</b> 当前第 4 步漏斗实时数据生成，导出的 HTML 已内嵌本地 TK 主图，可离线发给各部门审阅。</li>
    <li>${matrix?.data?.summary?.fallbackCandidates ? `本轮包含 ${matrix.data.summary.fallbackCandidates} 款矩阵兜底验证款（所在格未达 1.5 倍 Lift 阈值），评审时须重点结合第 5 步竞品 366 天数据把关。` : '全部候选均由矩阵机会格按规则 v1.2 筛出。'}</li>
    <li>品牌名称仅作设计语言参照，严禁出现在我方商品标题、五点、A+ 或广告文案中。</li>
  </ul></div>
</section>
${LIGHTBOX_HTML}
</div></body></html>`;

  return { html, stats: { total: totalIn, shortlist: shortlist.length, rounds: rounds.length } };
}

export function buildStep4Xlsx({ project, funnelRows = [], summary, selections = [], products = [], brands = [] }) {
  const byId = new Map(products.map((p) => [String(p.id), p]));
  const selByPid = new Map(selections.map((s) => [String(s.productId), s]));
  const getR = (row, k) => (row.rounds || []).find((x) => x.key === k) || {};
  const keptDest = new Set(['稳妥款', '可做款', '待供应链审查', '保留']);
  const shortlist = funnelRows.filter((r) => keptDest.has(r.destination) || selByPid.has(String(r.productId)));

  const headers1 = [
    '款号', '商品ID', '商品名称', '店铺', '均价($)', '近30天GMV($)', '近30天销量', '达人数',
    '去向', '综合分档', '平替成立度', '需求证据', '能拍出来', '供应链审查', '参考品牌', '设计元素', '人群×场景×风格', '原因/提醒', 'EchoTik链接',
  ];
  const toRow = (row) => {
    const p = row.product || byId.get(String(row.productId)) || {};
    const sel = selByPid.get(String(row.productId));
    const mx = row.matrix || {};
    return [
      sel?.styleCode || '',
      String(row.productId || ''),
      p.cn_name || p.title || '',
      p.shop || '',
      p.price ?? '',
      mx.gmv != null ? Math.round(mx.gmv) : (p.gmv_30d ?? ''),
      p.sales_30d ?? '',
      p.creators ?? '',
      row.destination || '',
      getR(row, 'grade').grade || '',
      getR(row, 'dupe').grade || '',
      getR(row, 'demand').grade || '',
      getR(row, 'shootable').grade || '',
      getR(row, 'supply').reason || '',
      mx.refBrand || mx.lang?.name || '',
      mx.element || '',
      `${p.grid?.crowd || ''} × ${p.grid?.scene || ''} × ${p.grid?.style || ''}`,
      row.reason || '',
      p.url || `https://echotik.live/products/${row.productId}`,
    ];
  };

  const roundsRows = (summary?.rounds || []).map((r) => [
    `第 ${r.no} 轮`, r.name, r.entered, r.passed, r.failed || 0, r.pooled || 0, r.pending || 0,
  ]);

  return buildXlsx([
    { name: '1_打样与候选名单', headers: headers1, rows: shortlist.map(toRow), widths: [12, 22, 44, 18, 10, 14, 10, 10, 14, 10, 10, 10, 10, 18, 18, 18, 24, 34, 42] },
    { name: '2_漏斗逐轮汇总', headers: ['轮次', '环节名称', '进入数', '通过数', '出局数', '观察池数', '待审查数'], rows: roundsRows, widths: [10, 20, 10, 10, 10, 10, 10] },
    { name: '3_全量逐款留痕', headers: headers1, rows: funnelRows.map(toRow), widths: [12, 22, 44, 18, 10, 14, 10, 10, 14, 10, 10, 10, 10, 18, 18, 18, 24, 34, 42] },
  ]);
}
