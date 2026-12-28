// 第 3 / 4 / 5 步报告 AI 深度业务分析生成器。
// 铁律：全部数字由脚本计算并以 JSON 喂给本地文字模型（Qwen / LLM），AI 只负责总结格局、风险、改款与定价决策建议，绝不编造数字。
// 若模型未配置或超时，自动降级为基于真实数据的结构化规则解读，绝不阻断报告打开或自动化流程。

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const SYSTEM_GUARD = `你是资深欧美跨境服装选品与平替开发总监。你的任务是根据系统脚本算好的真实数据，输出客观、犀利、可落地的中文业务分析。
铁律：
1. 只能引用输入 JSON 里给出的真实数字，严禁编造任何销量、价格、占比或竞品数量。
2. 严禁写“一定能解决”“直接开款”，所有未打样验证的痛点或假设一律写“待打样验证”或“需供应链核实”。
3. 说人话、短句干货，不用晦涩内部黑话，只返回合法 JSON。`;

function normalizeList(v, max = 6) {
  if (!Array.isArray(v)) return [];
  return v.map((x) => String(x || '').trim()).filter(Boolean).slice(0, max);
}

/** 第 3 步（格子矩阵）AI 深度分析 */
export async function generateStep3Analysis({ project, matrix, products = [], brands = [], llm = null, signal } = {}) {
  const m = matrix?.data || {};
  const sm = m.summary || {};
  const cells = m.cells || [];
  const rows = matrix?.rows || [];
  const byId = new Map(products.map((p) => [String(p.id), p]));

  const topCells = [...cells]
    .sort((a, b) => (b.opportunity ? 1 : 0) - (a.opportunity ? 1 : 0) || (b.I || 0) - (a.I || 0))
    .slice(0, 10)
    .map((c) => ({
      cell: c.cell, G: c.G, H: c.H, gmv30d: Math.round(c.I || 0), avgGmv: Math.round(c.L || 0),
      topShare: c.M != null ? Number((c.M * 100).toFixed(1)) : null,
      lift: c.lift != null ? Number(c.lift.toFixed(2)) : null,
      opportunity: Boolean(c.opportunity), failed: c.failed || [], candidates: c.candidates || 0,
    }));

  const cands = rows.filter((r) => r.status === 'candidate')
    .sort((a, b) => (a.fallback?.rank ?? 999) - (b.fallback?.rank ?? 999) || (b.gmv || 0) - (a.gmv || 0))
    .slice(0, 15)
    .map((r) => {
      const p = byId.get(String(r.id)) || {};
      return {
        id: String(r.id), title: (p.cn_name || p.title || '').slice(0, 60),
        price: p.price ?? null, gmv30d: Math.round(r.gmv || p.gmv_30d || 0),
        cell: r.cell3 || '', refBrand: r.refBrand || r.lang?.best?.name || '',
        langK: r.langK || 0, element: r.element || '', lane: r.lane || '',
        fallback: Boolean(r.fallback),
      };
    });

  const payload = {
    project: project?.name || '',
    total: sm.total || 0, pool: sm.pool || 0, placed: sm.placed || 0,
    opportunities: sm.opportunities || 0, watch: sm.watch || 0,
    candidates: sm.candidates || cands.length, fallbackCandidates: sm.fallbackCandidates || 0,
    checksPassed: sm.checksPassed || {},
    directions: sm.directions || [],
    topCells,
    candidatesSample: cands,
    activeBrandsCount: brands.filter((b) => b.language?.affinity && b.status !== 'excluded').length,
  };

  const fallback = {
    source: 'fallback',
    model: '',
    generatedAt: new Date().toISOString(),
    summary: `本轮 ${payload.total} 款中过硬门 ${payload.pool} 款、落格 ${payload.placed} 款；机会格 ${payload.opportunities} 个${payload.fallbackCandidates ? `，当前按兜底验证机制选出 ${payload.fallbackCandidates} 款进入下一轮` : `，正常筛出 ${payload.candidates} 款候选`}。`,
    highlights: [
      topCells[0] ? `成交最大赛道为「${topCells[0].cell.replaceAll('|', ' · ')}」（${topCells[0].G} 款，近30天 $${topCells[0].gmv30d.toLocaleString()}，带语言 ${topCells[0].H} 款）。` : '当前暂无高成交聚焦格。',
      payload.opportunities === 0 ? 'C4/C5（品牌语言溢价 ≥ 1.5 倍）暂无格子通过，说明该类目头部大盘偏通用基础款，选款时须重点筛高价差平替款并在第 5 步核验 366 天体量。' : `共命中 ${payload.opportunities} 个全达标机会格，可优先从这些格子的正式位挑款。`,
    ],
    risks: [
      sm.sizeUnverified ? `有 ${sm.sizeUnverified} 款尚未核验评论尺码，需在第 4/5 步复核尺码退货风险。` : '尺码门已核验。',
      payload.fallbackCandidates ? '本轮候选来自兜底验证池，不可直接定版开款，须经第 4 步人工筛选与第 5 步竞品 366 天核验。' : '建议重点核对单店集中度与大牌独有印花合规风险。',
    ],
    nextActions: [
      '从下方第一梯队里勾选真正想进入第 4 步漏斗的款（淘汰明显通用基础款或高侵权印花款）。',
      '对看中的款在第 4 步优先补齐 2–5 月销量与低星评论痛点。',
    ],
    itemNotes: [],
  };

  if (!llm?.configured) return fallback;
  try {
    const prompt = [
      { role: 'system', content: SYSTEM_GUARD },
      {
        role: 'user',
        content: `这是第 3 步「格子矩阵」脚本算出的真实汇总数据，请给出简明深刻的选品分析（返回 JSON）：
{"summary":"2-3句总评本轮格局与核心结论","highlights":["3-4条关键机会与白空间发现"],"risks":["2-3条本轮选品主要风险"],"nextActions":["2-3条给选品团队下一步动作建议"],"itemNotes":[{"id":"商品ID","note":"一句话平替切入点与改款避雷建议（挑最值得关注的5-8款写）"}]}

数据：
${JSON.stringify(payload)}`,
      },
    ];
    const r = await llm.chat(prompt, { json: true, maxTokens: 2200, temperature: 0.3, signal });
    const j = r.json || {};
    if (!j.summary) return fallback;
    return {
      source: 'llm',
      model: r.model || '',
      generatedAt: new Date().toISOString(),
      summary: String(j.summary).trim(),
      highlights: normalizeList(j.highlights, 5),
      risks: normalizeList(j.risks, 4),
      nextActions: normalizeList(j.nextActions, 4),
      itemNotes: Array.isArray(j.itemNotes) ? j.itemNotes.filter((x) => x?.id && x?.note).slice(0, 12).map((x) => ({ id: String(x.id), note: String(x.note).trim() })) : [],
    };
  } catch {
    return fallback;
  }
}

/** 第 4 步（漏斗与打样名单）AI 深度分析 */
export async function generateStep4Analysis({ project, funnelRows = [], summary = {}, selections = [], products = [], llm = null, signal } = {}) {
  const byId = new Map(products.map((p) => [String(p.id), p]));
  const selByPid = new Map(selections.map((s) => [String(s.productId), s]));
  const keptDest = new Set(['稳妥款', '可做款', '待供应链审查', '保留']);
  const shortlist = funnelRows.filter((r) => keptDest.has(r.destination) || selByPid.has(String(r.productId))).slice(0, 20);

  const items = shortlist.map((r) => {
    const p = r.product || byId.get(String(r.productId)) || {};
    const sel = selByPid.get(String(r.productId));
    const rd = (k) => (r.rounds || []).find((x) => x.key === k)?.grade || '';
    return {
      id: String(r.productId), styleCode: sel?.styleCode || '',
      title: (p.cn_name || p.title || '').slice(0, 56),
      price: p.price ?? null, gmv30d: Math.round(r.matrix?.gmv || p.gmv_30d || 0),
      destination: r.destination, grade: rd('grade'), dupe: rd('dupe'), demand: rd('demand'), shootable: rd('shootable'),
      refBrand: r.matrix?.refBrand || '', element: r.matrix?.element || '',
      fallback: Boolean(r.matrix?.fallback),
      hasMonthly: Object.keys(p.monthly || {}).length > 0,
      hasReviews: (p.reviewStats?.total || 0) > 0,
    };
  });

  const payload = {
    project: project?.name || '',
    totalIn: summary?.total || funnelRows.length,
    destinations: summary?.destinations || {},
    shortlistCount: shortlist.length,
    items,
  };

  const missingMonthly = items.filter((x) => !x.hasMonthly).length;
  const fallbackCount = items.filter((x) => x.fallback).length;
  const fallback = {
    source: 'fallback',
    model: '',
    generatedAt: new Date().toISOString(),
    summary: `本轮 ${payload.totalIn} 款经逐轮筛选后留下 ${items.length} 款进入打样/待供应链审查名单${fallbackCount ? `（含 ${fallbackCount} 款兜底验证款）` : ''}。建议先从中挑出 3–5 款高价差、设计元素清晰的款优先进第 5 步查 366 天竞品。`,
    highlights: [
      items[0] ? `成交排前的重点候选：${items.slice(0, 3).map((x) => `${x.styleCode || x.id.slice(-6)}($${x.price ?? '—'}/$${x.gmv30d.toLocaleString()})`).join('、')}。` : '当前尚无入围打样款。',
      '通过分批送进第 5 步核验，可大幅降低 EchoTik 访问频次与风控风险。',
    ],
    risks: [
      missingMonthly ? `名单中有 ${missingMonthly}/${items.length} 款缺 2–5 月逐月销量，季节持久性需在第 5 步 366 天补数中核验。` : '入选款已具备月销数据。',
      '带大牌明显特色印花的款在溶图与打样前须改为原创花型，仅借鉴廓形与通用工艺。',
    ],
    nextActions: [
      '在下方勾选 3–6 款最想测的款确认进入第 5 步（其余先留观察池，不浪费竞品查询额度）。',
      '同步将入选清单交供应链核对面料克重与出厂价底线。',
    ],
    itemNotes: [],
  };

  if (!llm?.configured || !items.length) return fallback;
  try {
    const prompt = [
      { role: 'system', content: SYSTEM_GUARD },
      {
        role: 'user',
        content: `这是第 4 步「漏斗筛选与打样名单」脚本算出的真实结果，请输出打样评审会执行摘要（返回 JSON）：
{"summary":"2-3句总结本批打样名单质量与优先级梯队","highlights":["3条最值得优先送第5步查竞品的款及理由"],"risks":["2-3条共同风险点（如兜底款、缺月销、供应链难点）"],"nextActions":["2-3条给选品/供应链/内容团队的下一步动作"],"itemNotes":[{"id":"商品ID","note":"一句话评审意见：优先测/谨慎测/待补什么"}]}

数据：
${JSON.stringify(payload)}`,
      },
    ];
    const r = await llm.chat(prompt, { json: true, maxTokens: 2200, temperature: 0.3, signal });
    const j = r.json || {};
    if (!j.summary) return fallback;
    return {
      source: 'llm',
      model: r.model || '',
      generatedAt: new Date().toISOString(),
      summary: String(j.summary).trim(),
      highlights: normalizeList(j.highlights, 5),
      risks: normalizeList(j.risks, 4),
      nextActions: normalizeList(j.nextActions, 4),
      itemNotes: Array.isArray(j.itemNotes) ? j.itemNotes.filter((x) => x?.id && x?.note).slice(0, 15).map((x) => ({ id: String(x.id), note: String(x.note).trim() })) : [],
    };
  } catch {
    return fallback;
  }
}

/** 第 5 步（单款定价决策）AI 深度分析 */
export async function generateStep5Analysis({ model, llm = null, signal } = {}) {
  const m = model || {};
  const payload = {
    styleCode: m.styleCode, productTitle: m.productTitle,
    poolCount: m.poolCount, lwCount: m.lwCount,
    coreCount: m.coreCards?.length || 0, coreExclTarget: m.coreExclTarget?.length || 0,
    refCount: m.refCards?.length || 0,
    champ: m.champIncl ? {
      id: m.champIncl.id, shop: m.champIncl.shop, price: m.champIncl.price, ship: m.champIncl.ship,
      landed: m.champIncl.landed, q366: m.champIncl.q366, gmv366: m.champIncl.gmv366, annualAvg: m.champIncl.annualAvg,
    } : null,
    champSharePct: m.champShare,
    priceGapPct: m.priceGapPct,
    dailySuggest: m.dailySuggest,
    promoSuggest: m.promoSuggest,
    askRow: m.askRow ? { name: m.askRow.name, price: m.askRow.price, r8: m.askRow.r8, r15: m.askRow.r15, r20: m.askRow.r20, p001Cny: m.askRow.p001Cny } : null,
    slowCount: m.slowRows?.length || 0,
    poolLowPct: m.poolLowPct,
  };

  const tight = payload.askRow && payload.askRow.r8 != null && payload.askRow.r8 < 8;
  const fallback = {
    source: 'fallback',
    model: '',
    generatedAt: new Date().toISOString(),
    summary: payload.champ
      ? `本款锚点「${payload.champ.shop}」近一年销量 ${payload.champ.q366} 件、到手价 $${payload.champ.landed}、全年成交均价 $${payload.champ.annualAvg ?? '—'}；按保守问价行测算 C_max 为 $${payload.askRow?.r20 ?? '—'}～$${payload.askRow?.r8 ?? '—'}（P001 约 ¥${payload.askRow?.p001Cny ?? '—'}），${tight ? '成本空间偏紧，须供应链核价后再定 Go/No-Go' : '存在一定成本操作空间，可拿问价区间向 3 家工厂核价'}。`
      : '暂无有效锚点数据，暂无法给出定价结论。',
    highlights: [
      payload.coreExclTarget === 0 ? '核心轨剔除目标款后非目标同款为 0，存在自我验证风险，建议核对下方 L2 参考轨确认是否真正同版型。' : `核心轨有 ${payload.coreExclTarget} 款非目标同款支撑定价，赛道验证相对充分。`,
      payload.priceGapPct != null && payload.priceGapPct > 15 ? `冠军全年成交均价较现价低 ${payload.priceGapPct}%，说明大促/用券占比高，切勿按虚高现价倒推成本。` : '冠军现价与全年成交均价接近，价格带相对稳定。',
    ],
    risks: [
      payload.champSharePct != null && payload.champSharePct >= 70 ? `冠军占参考轨总销量 ${payload.champSharePct}%，存在明显单款依赖风险。` : '销量分布相对均衡。',
      payload.poolLowPct != null ? `召回候选池中有 ${payload.poolLowPct}% 的商品近 90 天销量低于 50 件，说明跟卖款需靠差异化卖点/视频破局。` : '建议重点核对面料手感与尺码差评。',
    ],
    nextActions: [
      payload.askRow ? `拿 $${payload.askRow.r20}～$${payload.askRow.r8}（P001 ≤ ¥${payload.askRow.p001Cny ?? '—'}）向至少 3 家工厂核实品质出厂价。` : '先补齐 366 天锚点数据再问价。',
      '若真实品质成本超过 C_max 红线，果断 No-Go，绝不降面料品质硬做。',
    ],
    itemNotes: [],
  };

  if (!llm?.configured || !payload.champ) return fallback;
  try {
    const prompt = [
      { role: 'system', content: SYSTEM_GUARD },
      {
        role: 'user',
        content: `这是第 5 步单款「定价决策报告」脚本算出的真实数据，请输出犀利客观的定价与 Go/No-Go 分析（返回 JSON）：
{"summary":"2-3句直接给结论：赛道值不值得跟、价格带怎么卡、成本空间紧不紧","highlights":["2-3条竞争格局与定价策略要点"],"risks":["2-3条最需要警惕的风险（单款依赖/均价落差/卖不动比例/成本红线）"],"nextActions":["2-3条给采购和运营的具体动作"]}

数据：
${JSON.stringify(payload)}`,
      },
    ];
    const r = await llm.chat(prompt, { json: true, maxTokens: 1600, temperature: 0.3, signal });
    const j = r.json || {};
    if (!j.summary) return fallback;
    return {
      source: 'llm',
      model: r.model || '',
      generatedAt: new Date().toISOString(),
      summary: String(j.summary).trim(),
      highlights: normalizeList(j.highlights, 4),
      risks: normalizeList(j.risks, 4),
      nextActions: normalizeList(j.nextActions, 4),
      itemNotes: [],
    };
  } catch {
    return fallback;
  }
}

/** 将缓存的 AI 分析渲染成可嵌入第 3 / 4 / 5 步 HTML 报告的统一视觉卡片。 */
export function renderAiAnalysisHtml(analysis, { accent = '#1f7a4d', bg = '#f3faf6', border = '#bfe2ce' } = {}) {
  if (!analysis || !analysis.summary) return '';
  const srcBadge = analysis.source === 'llm'
    ? `AI 深度分析 · ${esc(analysis.model || '本地文字模型')}`
    : '规则智能摘要（配置文字模型后可升级为 AI 深度解读）';
  const timeStr = analysis.generatedAt ? String(analysis.generatedAt).slice(0, 16).replace('T', ' ') : '';
  const listHtml = (title, items) => (items?.length
    ? `<div><div style="font-weight:700;font-size:12.5px;color:${accent};margin-bottom:4px">${esc(title)}</div><ul style="margin:0;padding-left:18px;font-size:13px;line-height:1.6">${items.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>`
    : '');
  return `<div class="ai-box" style="background:${bg};border:1.5px solid ${border};border-left:5px solid ${accent};border-radius:12px;padding:15px 18px;margin:14px 0">
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px">
      <b style="font-size:15px;color:${accent}">深度业务分析与选品建议</b>
      <span style="font-size:11.5px;color:#556;background:#fff;border:1px solid ${border};border-radius:999px;padding:2px 9px">${srcBadge}${timeStr ? ` · ${esc(timeStr)}` : ''}</span>
    </div>
    <p style="margin:0 0 10px;font-size:14px;line-height:1.65;color:#1b2430"><b>核心判断：</b>${esc(analysis.summary)}</p>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px">
      ${listHtml('机会与亮点', analysis.highlights)}
      ${listHtml('风险与卡点', analysis.risks)}
      ${listHtml('下一步动作', analysis.nextActions)}
    </div>
  </div>`;
}
