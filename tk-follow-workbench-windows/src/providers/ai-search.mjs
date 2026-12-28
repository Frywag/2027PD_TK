// 步骤 1「找新品牌」多引擎 AI 联网搜索适配层：
// 1. Tavily Search API（英文海外搜索，返回清洗正文 + 真实官网 URL）
// 2. Exa API（Find Similar 按对标官网找同类独立站 + 神经语义搜索）
// 3. Perplexity (sonar) / 火山方舟豆包联网 (Responses web_search) / 博查 Bocha
// 最后统一过滤买手店/媒体/社媒域名、借助本地文字模型提炼结构化品牌、按主域名与规范名去重合并，交给下游官网实测落库。
import { domainOf, registrableDomain, categoryOf, AUDIENCE_CELLS, parseModelLeads } from '../domain/brand-discovery.mjs';
import { parseJsonLoose } from './llm.mjs';

// 排除多品牌买手店、综合电商、时尚媒体、评测站、社媒与百科（只留品牌官方独立站）
export const BLOCKED_DOMAINS = new Set([
  'amazon.com', 'ebay.com', 'etsy.com', 'walmart.com', 'target.com', 'costco.com', 'shein.com', 'temu.com', 'aliexpress.com',
  'revolve.com', 'nordstrom.com', 'nordstromrack.com', 'shopbop.com', 'anthropologie.com', 'net-a-porter.com', 'farfetch.com',
  'ssense.com', 'saksfifthavenue.com', 'neimanmarcus.com', 'bloomingdales.com', 'macys.com', 'bergdorfgoodman.com', 'fwrd.com',
  'mytheresa.com', 'matchesfashion.com', 'asos.com', 'zalando.com', 'zappos.com', 'dillards.com', 'kohls.com', 'tjmaxx.com',
  'poshmark.com', 'depop.com', 'therealreal.com', 'thredup.com', 'vestiairecollective.com', 'mercari.com', 'grailed.com',
  'renttherunway.com', 'nuuly.com', 'lulus.com', 'boohoo.com', 'prettylittlething.com', 'fashionnova.com', 'chewy.com',
  'vogue.com', 'elle.com', 'harpersbazaar.com', 'whowhatwear.com', 'byrdie.com', 'instyle.com', 'glamour.com', 'marieclaire.com',
  'refinery29.com', 'thecut.com', 'nymag.com', 'nytimes.com', 'forbes.com', 'businessinsider.com', 'insider.com', 'cosmopolitan.com',
  'gq.com', 'esquire.com', 'people.com', 'usmagazine.com', 'popsugar.com', 'buzzfeed.com', 'goodhousekeeping.com', 'townandcountrymag.com',
  'editorialist.com', 'purewow.com', 'theeverygirl.com', 'thezoereport.com', 'goodonyou.eco', 'thegoodtrade.com', 'sustainablejungle.com',
  'reddit.com', 'quora.com', 'pinterest.com', 'instagram.com', 'facebook.com', 'tiktok.com', 'youtube.com', 'youtu.be',
  'twitter.com', 'x.com', 'linkedin.com', 'wikipedia.org', 'medium.com', 'substack.com', 'blogspot.com', 'wordpress.com',
  'shopify.com', 'trustpilot.com', 'similarweb.com', 'crunchbase.com', 'google.com', 'bing.com', 'duckduckgo.com',
  'tracxn.com', 'triplewhale.com', 'accio.com', 'adlibrary.com', 'aims360.com', 'akta.pro', 'flux.agency',
  'fashionweekonline.com', 'ctfassets.net', 'github.io', 'statista.com', 'zoominfo.com', 'pitchbook.com',
  'cbinsights.com', 'g2.com', 'capterra.com', 'prnewswire.com', 'businesswire.com', 'retaildive.com',
  'modernretail.co', 'glossy.co', 'bof.com', 'businessoffashion.com', 'wwd.com', 'fashionunited.com',
]);

const NOISE_TITLE_RE = /\b(best|top\s+\d+|brands?\s+like|guide|review|where\s+to\s+buy|alternatives?|statistics|company\s+profile|affiliate|commission|visibility|ranking|their\s+ads|market\s+size|industry\s+report|case\s+study|directory|software|erp|saas)\b/i;

const EXCLUDE_DOMAINS_LIST = [...BLOCKED_DOMAINS];

const normName = (s = '') => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '');

export function isBlockedDomain(hostOrKey = '') {
  const d = domainOf(hostOrKey);
  if (!d) return true;
  if (BLOCKED_DOMAINS.has(d.key)) return true;
  if (/\.(gov|edu|org|agency|pro|io)$/i.test(d.key) && !/shop|dress|wear|label|fashion|boutique|studio/i.test(d.key)) return true;
  if (/^(assets|cdn|static|img|media|blog|news|docs)\./i.test(d.host)) return true;
  return false;
}

function guessBrandNameFromHost(key = '') {
  const seg = String(key || '').split('.')[0] || '';
  const cleaned = seg.replace(/^(shop|the|wear|us|get|my|love)(?=[a-z]{4,})/i, '');
  return cleaned.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()).trim() || seg;
}

/** 构造英文搜索词（结合品类、门槛、年龄段、自定义关键词与对标品牌）。 */
export function buildSearchQueries({ category = 'dresses', threshold = 180, ageMin = 25, ageMax = 45, query = '', seedBrands = [] } = {}) {
  const cat = categoryOf(category);
  const custom = String(query || '').trim();
  const seeds = seedBrands.map((s) => s.name || s.key).filter(Boolean).slice(0, 4);
  const queries = [];
  if (custom) {
    queries.push(`${custom} official website DTC brand US`);
    queries.push(`best ${custom} brands independent online store`);
  }
  if (category === 'dresses') {
    queries.push(`best women's midi maxi dress brands $${threshold} to $400 US shoppers`);
    if (seeds.length) {
      queries.push(`clothing brands like ${seeds.slice(0, 3).join(' and ')} dresses`);
    } else {
      queries.push('clothing brands like Reformation Doen Farm Rio Sezane dresses');
    }
    queries.push('independent women dress boutiques online store US 2025 2026');
  } else {
    queries.push(`best DTC ${cat.en} brands US official website`);
    if (seeds.length) queries.push(`brands similar to ${seeds.slice(0, 3).join(' ')} official website`);
  }
  return [...new Set(queries)].slice(0, 4);
}

/** 解析用户输入的对标品牌/网址列表，若为空则回退取品牌库里的头部目标品牌。 */
export function resolveSeedUrls(seedInput = '', libraryBrands = [], limit = 4) {
  const out = [];
  const seen = new Set();
  const push = (name, rawUrl) => {
    const d = domainOf(rawUrl);
    if (!d || isBlockedDomain(d.key) || seen.has(d.key)) return;
    seen.add(d.key);
    out.push({ name: name || guessBrandNameFromHost(d.key), url: d.url, key: d.key });
  };
  const byNorm = new Map(libraryBrands.map((b) => [normName(b.name), b]));
  for (const token of String(seedInput || '').split(/[\r\n,，;；]+/).map((s) => s.trim()).filter(Boolean)) {
    const d = domainOf(token);
    if (d) { push('', d.url); continue; }
    const hit = byNorm.get(normName(token));
    if (hit?.url) push(hit.name, hit.url);
  }
  if (!out.length) {
    const sorted = [...libraryBrands]
      .filter((b) => b.url && b.status !== 'excluded')
      .sort((a, b) => (b.medianPrice || 0) - (a.medianPrice || 0));
    for (const b of sorted) {
      push(b.name, b.url);
      if (out.length >= limit) break;
    }
  }
  return out.slice(0, limit);
}

/** 从 Tavily / Exa / Bocha 的原始网页搜索结果里提炼结构化品牌列表（有文字模型时由模型洗稿提取，否则用域名直提兜底）。 */
export async function extractLeadsFromWebResults({
  results = [], category = 'dresses', threshold = 180, ageMin = 25, ageMax = 45, exclude = [], llm = null, signal,
}) {
  if (!results.length) return [];
  const directLeads = [];
  const snippetLines = [];

  for (const r of results) {
    const d = domainOf(r.url || '');
    // 直接把 URL 当候选品牌只适用于 Exa Find Similar（它直接返回同类独立站）或无本地模型兜底时；
    // Tavily/博查搜到的多为时尚榜单/媒体文章，必须由本地文字模型从正文里提取真实品牌名与官网，避免把文章站/B2B博客塞进候选库。
    const allowDirect = r.engine === 'exa' && r.seedBrand;
    if ((allowDirect || !llm?.configured) && d && !isBlockedDomain(r.url)) {
      const titleClean = String(r.title || '').split(/\s*[|\-–—·:]\s*/)[0].trim().slice(0, 60);
      const isNoise = NOISE_TITLE_RE.test(r.title || '') || /%|\d{4}/.test(titleClean);
      if (!isNoise && titleClean.length >= 2 && titleClean.length <= 36) {
        directLeads.push({
          name: titleClean,
          domain: d.url,
          key: d.key,
          source: r.engine || 'tavily',
          category,
          note: r.seedBrand ? `Exa 与 ${r.seedBrand} 同类相似独立站` : String(r.snippet || '').slice(0, 90),
        });
      }
    }
    const snip = String(r.snippet || '').replace(/\s+/g, ' ').trim().slice(0, 360);
    if (r.title || snip) {
      snippetLines.push(`[${r.engine}] ${r.title || ''} (${r.url || ''})\n${snip}`);
    }
  }

  let llmLeads = [];
  if (llm?.configured && snippetLines.length) {
    const dress = !category || category === 'dresses';
    const catEn = categoryOf(category).en;
    const prompt = [
      {
        role: 'system',
        content: 'You are a US DTC brand researcher. Extract independent consumer brands and their official US websites from the web search snippets below. Return strict JSON only.',
      },
      {
        role: 'user',
        content: `From the web search results below, extract up to 35 independent brands that sell ${catEn} through their OWN official website to US customers (target US women aged ${ageMin}-${ageMax}, regular median price roughly $${threshold}+).
RULES:
- NEVER include multi-brand retailers, department stores, marketplaces, or fashion magazines (e.g. Revolve, Nordstrom, Shopbop, Anthropologie, Net-a-Porter, Vogue, Elle, WhoWhatWear, Amazon).
- Skip these already-known brands: ${exclude.slice(0, 150).join(', ') || '(none)'}.
- For each brand return: name, domain (official US storefront host like "www.example.com"), ${dress ? 'dressUrl (if known else ""), ' : ''}ageMin, ageMax, ${dress ? `audience (one of: ${AUDIENCE_CELLS.join(' / ')}), family (one of: 波西米亚飘逸 / 缩褶棉质田园 / 浪漫甜美荷叶 / 缎面宾客伴娘 / 修身性感晚装 / 经典通勤学院 / 鲜艳印花度假 / 精致浪漫女性化), ` : ''}priceGuess (USD number or null), reason (1 short sentence in Simplified Chinese), engine (which tag [tavily]/[exa]/[bocha] mentioned it).
Return {"brands":[...]}.

SEARCH RESULTS:
${snippetLines.slice(0, 45).join('\n\n')}`,
      },
    ];
    try {
      const reply = await llm.chat(prompt, { json: true, maxTokens: 5000, temperature: 0.2, signal });
      const rawList = Array.isArray(reply.json) ? reply.json : (reply.json?.brands || []);
      const engineByKey = new Map();
      for (const x of rawList) {
        const d = domainOf(x?.domain || x?.website || x?.url || '');
        const eng = String(x?.engine || '').toLowerCase().replace(/[^a-z_]/g, '');
        if (d && ['tavily', 'exa', 'bocha', 'perplexity', 'ark'].includes(eng)) engineByKey.set(d.key, eng);
      }
      llmLeads = parseModelLeads(reply.json, { category }).map((l) => ({
        ...l,
        source: engineByKey.get(l.key) || results[0]?.engine || 'tavily',
      }));
    } catch {
      // 模型提取失败时自动保留直接域名提炼结果
    }
  }

  return [...llmLeads, ...directLeads];
}

/** 统一清洗与跨引擎去重合并：过滤黑名单域名，按主域名 key + 规范品牌名去重并合并来源标签与元信息。 */
export function cleanAndDedupLeads(leads = [], { excludeKeys = new Set(), excludeNames = new Set() } = {}) {
  const byKey = new Map();
  const keyByName = new Map();
  let blockedCount = 0;
  let dupCount = 0;
  let existedCount = 0;

  for (const raw of leads) {
    if (!raw) continue;
    const d = domainOf(raw.domain || raw.url || raw.key || '');
    if (!d) { blockedCount += 1; continue; }
    if (isBlockedDomain(d.key)) { blockedCount += 1; continue; }
    const name = String(raw.name || guessBrandNameFromHost(d.key)).trim().slice(0, 80);
    const nk = normName(name);
    if (!nk) { blockedCount += 1; continue; }
    if (excludeKeys.has(d.key) || excludeNames.has(nk)) { existedCount += 1; continue; }

    const existingKey = byKey.has(d.key) ? d.key : (keyByName.get(nk) || '');
    const srcList = Array.isArray(raw.sources) ? raw.sources : [raw.source].filter(Boolean);
    if (existingKey) {
      dupCount += 1;
      const prev = byKey.get(existingKey);
      prev.sources = [...new Set([...prev.sources, ...srcList])];
      for (const k of ['audience', 'family', 'age', 'listUrl', 'priceGuess']) {
        if ((prev[k] == null || prev[k] === '') && raw[k] != null && raw[k] !== '') prev[k] = raw[k];
      }
      if (raw.note && (!prev.note || prev.note.length < raw.note.length)) prev.note = raw.note;
      continue;
    }

    const entry = {
      name,
      domain: d.url,
      key: d.key,
      source: srcList[0] || 'tavily',
      sources: srcList.length ? [...new Set(srcList)] : ['tavily'],
      category: raw.category || 'dresses',
      audience: raw.audience || '',
      family: raw.family || '',
      age: raw.age || null,
      listUrl: raw.listUrl || '',
      priceGuess: raw.priceGuess ?? null,
      note: String(raw.note || '').trim().slice(0, 140),
    };
    byKey.set(d.key, entry);
    keyByName.set(nk, d.key);
  }

  // 多引擎共同命中的排在前面，置信度最高
  const cleaned = [...byKey.values()].sort((a, b) => b.sources.length - a.sources.length || a.name.localeCompare(b.name));
  return { leads: cleaned, stats: { raw: leads.length, cleaned: cleaned.length, blocked: blockedCount, deduped: dupCount, existed: existedCount } };
}

export function createAiSearch(cfg = {}, { fetchImpl = fetch } = {}) {
  const timeoutMs = Number(cfg.timeoutMs) || 45_000;
  const tavily = cfg.tavily || {};
  const exa = cfg.exa || {};
  const perplexity = cfg.perplexity || {};
  const bocha = cfg.bocha || {};
  const ark = cfg.ark || {};

  const status = () => ({
    tavily: Boolean(tavily.apiKey),
    exa: Boolean(exa.apiKey),
    perplexity: Boolean(perplexity.apiKey),
    bocha: Boolean(bocha.apiKey),
    ark: Boolean(ark.apiKey && ark.model),
    online_llm: Boolean(perplexity.apiKey || bocha.apiKey || (ark.apiKey && ark.model)),
    any: Boolean(tavily.apiKey || exa.apiKey || perplexity.apiKey || bocha.apiKey || (ark.apiKey && ark.model)),
  });

  async function postJson(url, headers, body, signal) {
    const timeout = AbortSignal.timeout(timeoutMs);
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: signal && AbortSignal.any ? AbortSignal.any([timeout, signal]) : timeout,
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = null; }
    if (!res.ok) {
      const msg = data?.error?.message || data?.detail || data?.message || text.slice(0, 240);
      throw new Error(`HTTP ${res.status}: ${msg}`);
    }
    return data || {};
  }

  /** 引擎 1：Tavily Search API */
  async function searchTavily(queries = [], { signal } = {}) {
    if (!tavily.apiKey) return { results: [], skipped: '未配置 TAVILY_API_KEY' };
    const results = [];
    for (const q of queries.slice(0, 3)) {
      const data = await postJson(tavily.baseUrl || 'https://api.tavily.com/search', {}, {
        api_key: tavily.apiKey,
        query: q,
        search_depth: 'advanced',
        max_results: 12,
        include_answer: true,
        exclude_domains: EXCLUDE_DOMAINS_LIST.slice(0, 40),
      }, signal);
      if (data.answer) results.push({ engine: 'tavily', title: `Tavily 摘要: ${q}`, url: '', snippet: data.answer });
      for (const r of data.results || []) {
        results.push({ engine: 'tavily', title: r.title || '', url: r.url || '', snippet: r.content || '' });
      }
    }
    return { results };
  }

  /** 引擎 2：Exa API（Find Similar 按对标官网找同类 + Neural Search） */
  async function searchExa(queries = [], seedUrls = [], { signal } = {}) {
    if (!exa.apiKey) return { results: [], skipped: '未配置 EXA_API_KEY' };
    const base = (exa.baseUrl || 'https://api.exa.ai').replace(/\/$/, '');
    const headers = { 'x-api-key': exa.apiKey };
    const results = [];
    // 2a. Find Similar：拿品牌库/用户输入对标官网直接找同类独立站
    for (const seed of seedUrls.slice(0, 3)) {
      const data = await postJson(`${base}/findSimilar`, headers, {
        url: seed.url,
        numResults: 12,
        excludeSourceDomain: true,
        excludeDomains: EXCLUDE_DOMAINS_LIST.slice(0, 40),
        contents: { text: { maxCharacters: 360 } },
      }, signal);
      for (const r of data.results || []) {
        results.push({ engine: 'exa', title: r.title || '', url: r.url || '', snippet: r.text || '', seedBrand: seed.name });
      }
    }
    // 2b. 语义搜索
    for (const q of queries.slice(0, 2)) {
      const data = await postJson(`${base}/search`, headers, {
        query: q,
        type: 'auto',
        numResults: 12,
        excludeDomains: EXCLUDE_DOMAINS_LIST.slice(0, 40),
        contents: { text: { maxCharacters: 360 } },
      }, signal);
      for (const r of data.results || []) {
        results.push({ engine: 'exa', title: r.title || '', url: r.url || '', snippet: r.text || '' });
      }
    }
    return { results };
  }

  /** 引擎 3a：Perplexity Sonar（自带联网搜索的大模型） */
  async function searchPerplexity(promptText, { category = 'dresses', signal } = {}) {
    if (!perplexity.apiKey) return { leads: [], skipped: '未配置 PERPLEXITY_API_KEY' };
    const base = (perplexity.baseUrl || 'https://api.perplexity.ai').replace(/\/$/, '');
    const data = await postJson(`${base}/chat/completions`, { Authorization: `Bearer ${perplexity.apiKey}` }, {
      model: perplexity.model || 'sonar',
      temperature: 0.2,
      messages: [
        { role: 'system', content: 'You are a US fashion brand researcher with live web access. Return valid JSON only: {"brands":[...]}.' },
        { role: 'user', content: promptText },
      ],
    }, signal);
    const content = data?.choices?.[0]?.message?.content || '';
    const parsed = parseJsonLoose(content);
    const leads = parseModelLeads(parsed, { category }).map((l) => ({ ...l, source: 'perplexity' }));
    return { leads };
  }

  /** 引擎 3b：火山方舟豆包联网（Responses API + web_search 工具） */
  async function searchArkWeb(promptText, { category = 'dresses', signal } = {}) {
    if (!ark.apiKey || !ark.model) return { leads: [], skipped: '未配置 ARK_SEARCH_MODEL 或 ARK_API_KEYS' };
    const base = (ark.baseUrl || 'https://ark.cn-beijing.volces.com/api/v3').replace(/\/$/, '');
    const data = await postJson(`${base}/responses`, { Authorization: `Bearer ${ark.apiKey}` }, {
      model: ark.model,
      tools: [{ type: 'web_search' }],
      input: [
        { role: 'system', content: 'You are a US DTC brand market analyst with live web search. Return strict JSON only: {"brands":[...]}.' },
        { role: 'user', content: promptText },
      ],
    }, signal);
    const textParts = [];
    if (typeof data.output_text === 'string') textParts.push(data.output_text);
    for (const item of data.output || []) {
      for (const c of item.content || []) {
        if (typeof c.text === 'string') textParts.push(c.text);
      }
    }
    const parsed = parseJsonLoose(textParts.join('\n'));
    const leads = parseModelLeads(parsed, { category }).map((l) => ({ ...l, source: 'ark' }));
    return { leads };
  }

  /** 引擎 3c：博查 Bocha Web Search（国内免代理） */
  async function searchBocha(queries = [], { signal } = {}) {
    if (!bocha.apiKey) return { results: [], skipped: '未配置 BOCHA_API_KEY' };
    const results = [];
    for (const q of queries.slice(0, 2)) {
      const data = await postJson(bocha.baseUrl || 'https://api.bochaai.com/v1/web-search', { Authorization: `Bearer ${bocha.apiKey}` }, {
        query: q,
        summary: true,
        count: 10,
      }, signal);
      const pages = data?.data?.webPages?.value || data?.webPages?.value || [];
      for (const r of pages) {
        results.push({ engine: 'bocha', title: r.name || r.title || '', url: r.url || '', snippet: r.summary || r.snippet || '' });
      }
    }
    return { results };
  }

  /**
   * 统一入口：并发跑选中的 AI 搜索引擎（tavily / exa / online_llm），然后清洗、过滤买手店/媒体、跨引擎去重合并。
   */
  async function discoverBrands({
    engines = [],
    category = 'dresses',
    threshold = 180,
    ageMin = 25,
    ageMax = 45,
    count = 25,
    query = '',
    seedInput = '',
    libraryBrands = [],
    excludeNames = [],
    excludeKeys = [],
    llm = null,
    log = () => {},
    signal,
  } = {}) {
    const seedUrls = resolveSeedUrls(seedInput, libraryBrands, 3);
    const queries = buildSearchQueries({ category, threshold, ageMin, ageMax, query, seedBrands: seedUrls });
    const cat = categoryOf(category);
    const dress = !category || category === 'dresses';
    const onlinePrompt = `Search the live web and list ${Math.min(35, Math.max(10, Number(count) || 25))} real, active US/international DTC brands that sell ${cat.en} through their own official website to US women aged ${ageMin}-${ageMax}, regular median price ~$${threshold}+.${query ? ` Focus on: ${query}.` : ''}${seedUrls.length ? ` Similar aesthetic/tier to: ${seedUrls.map((s) => s.name).join(', ')}.` : ''}
Exclude multi-brand retailers/marketplaces (Revolve, Nordstrom, Shopbop, Amazon, etc.) and exclude these already-known brands: ${excludeNames.slice(0, 120).join(', ') || '(none)'}.
Return JSON {"brands":[{"name":"...","domain":"www.example.com",${dress ? '"dressUrl":"",' : ''}"ageMin":25,"ageMax":42,${dress ? `"audience":"${AUDIENCE_CELLS[0]}","family":"精致浪漫女性化",` : ''}"priceGuess":240,"reason":"一句中文说明为什么贴合"}]}.`;

    const rawWebResults = [];
    const directEngineLeads = [];
    const byEngine = {};
    const errors = [];

    const tasks = [];
    if (engines.includes('tavily')) {
      tasks.push(searchTavily(queries, { signal }).then((r) => {
        if (r.skipped) { byEngine.tavily = { skipped: r.skipped, hits: 0 }; log(`Tavily 跳过：${r.skipped}`, 'WARN'); return; }
        byEngine.tavily = { hits: r.results.length };
        rawWebResults.push(...r.results);
        log(`Tavily 联网搜到 ${r.results.length} 条结果（${queries.slice(0, 3).length} 组词）`);
      }).catch((e) => {
        errors.push(`Tavily: ${e.message}`);
        byEngine.tavily = { error: e.message, hits: 0 };
        log(`Tavily 搜索失败：${e.message}`, 'WARN');
      }));
    }

    if (engines.includes('exa')) {
      tasks.push(searchExa(queries, seedUrls, { signal }).then((r) => {
        if (r.skipped) { byEngine.exa = { skipped: r.skipped, hits: 0 }; log(`Exa 跳过：${r.skipped}`, 'WARN'); return; }
        byEngine.exa = { hits: r.results.length, seeds: seedUrls.map((s) => s.name) };
        rawWebResults.push(...r.results);
        log(`Exa 同类发现 + 语义搜到 ${r.results.length} 条结果（对标官网：${seedUrls.map((s) => s.name).join('、') || '无'}）`);
      }).catch((e) => {
        errors.push(`Exa: ${e.message}`);
        byEngine.exa = { error: e.message, hits: 0 };
        log(`Exa 搜索失败：${e.message}`, 'WARN');
      }));
    }

    if (engines.includes('online_llm')) {
      if (perplexity.apiKey) {
        tasks.push(searchPerplexity(onlinePrompt, { category, signal }).then((r) => {
          byEngine.perplexity = { hits: r.leads.length };
          directEngineLeads.push(...r.leads);
          log(`Perplexity 联网返回 ${r.leads.length} 个候选品牌`);
        }).catch((e) => {
          errors.push(`Perplexity: ${e.message}`);
          byEngine.perplexity = { error: e.message, hits: 0 };
          log(`Perplexity 联网失败：${e.message}`, 'WARN');
        }));
      }
      if (ark.apiKey && ark.model) {
        tasks.push(searchArkWeb(onlinePrompt, { category, signal }).then((r) => {
          byEngine.ark = { hits: r.leads.length };
          directEngineLeads.push(...r.leads);
          log(`豆包联网（${ark.model}）返回 ${r.leads.length} 个候选品牌`);
        }).catch((e) => {
          errors.push(`豆包联网: ${e.message}`);
          byEngine.ark = { error: e.message, hits: 0 };
          log(`豆包联网失败：${e.message}`, 'WARN');
        }));
      }
      if (bocha.apiKey) {
        tasks.push(searchBocha(queries, { signal }).then((r) => {
          byEngine.bocha = { hits: r.results.length };
          rawWebResults.push(...r.results);
          log(`博查搜索返回 ${r.results.length} 条结果`);
        }).catch((e) => {
          errors.push(`博查: ${e.message}`);
          byEngine.bocha = { error: e.message, hits: 0 };
          log(`博查搜索失败：${e.message}`, 'WARN');
        }));
      }
      if (!perplexity.apiKey && !(ark.apiKey && ark.model) && !bocha.apiKey) {
        byEngine.online_llm = { skipped: '未配置 PERPLEXITY_API_KEY / ARK_SEARCH_MODEL / BOCHA_API_KEY', hits: 0 };
        log('Perplexity / 豆包联网 / 博查 均未配置 Key，跳过', 'WARN');
      }
    }

    await Promise.all(tasks);

    const extracted = rawWebResults.length
      ? await extractLeadsFromWebResults({ results: rawWebResults, category, threshold, ageMin, ageMax, exclude: excludeNames, llm, signal })
      : [];

    const merged = cleanAndDedupLeads([...directEngineLeads, ...extracted], {
      excludeKeys: new Set(excludeKeys.map((k) => registrableDomain(k))),
      excludeNames: new Set(excludeNames.map(normName).filter(Boolean)),
    });

    log(`AI 搜索清洗去重完成：原始提取 ${merged.stats.raw} 条 → 过滤买手店/媒体 ${merged.stats.blocked}、跨引擎合并重复 ${merged.stats.deduped}、跳过已有 ${merged.stats.existed} → 新独立站候选 ${merged.stats.cleaned} 家`);
    return { leads: merged.leads, stats: { ...merged.stats, byEngine, queries, seeds: seedUrls.map((s) => s.key), errors } };
  }

  return { status, discoverBrands, searchTavily, searchExa, searchPerplexity, searchArkWeb, searchBocha };
}
