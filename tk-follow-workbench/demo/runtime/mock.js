/* 演示版运行时：在浏览器里假装成 Mac 主机。
   - 所有 /api/ 请求由 demo-data.js 里录制的真实返回回答（demo/record/record.mjs 用真服务端录的）。
   - 数据按“阶段”切换：点到录制过的操作（导入、采集、继续、生成…）时，按录制时间线回放任务进度和实时推送，放完进入下一阶段。
   - 进度存在本机 localStorage（拿不到时用 window.name），所以跨页面接得上；“重置演示”回到起点。
   必须在 common.js 之前加载。 */
(() => {
  const DATA = window.TKDEMO_DATA;
  if (!DATA) { console.error('demo-data.js 没加载'); return; }
  const realFetch = window.fetch.bind(window);
  const RealEventSource = window.EventSource;
  const STORE_KEY = 'tkdemo:state';
  const MAX_GAP = 1400; // 回放时两条记录之间最多等多久
  const TAIL = 500;

  // ---------- 状态 ----------
  const fresh = () => ({ data: DATA.generatedAt, stage: DATA.stages[0].id, replay: null, loggedIn: false, done: [], patches: {}, sim: { offline: false, egoDown: false }, tour: { step: 0, open: true } });
  const storage = {
    read() {
      try { const v = localStorage.getItem(STORE_KEY); if (v) return JSON.parse(v); } catch { /* 拿不到就用 window.name */ }
      try { if (String(window.name).startsWith('tkdemo:')) return JSON.parse(window.name.slice(7)); } catch { /* ignore */ }
      return null;
    },
    write(s) {
      const text = JSON.stringify(s);
      try { localStorage.setItem(STORE_KEY, text); } catch { /* ignore */ }
      try { window.name = `tkdemo:${text}`; } catch { /* ignore */ }
    },
  };
  let state = storage.read();
  if (!state || state.data !== DATA.generatedAt) state = fresh();
  state.sim = state.sim || { offline: false, egoDown: false };
  state.tour = state.tour || { step: 0, open: true };
  const save = () => storage.write(state);

  const stageIndex = (id) => DATA.stages.findIndex((s) => s.id === id);
  const stageById = (id) => DATA.stages.find((s) => s.id === id) || DATA.stages[0];
  const actionById = (id) => DATA.actions.find((a) => a.id === id);
  // 录制时间平移到“刚才”：最后一条记录 ≈ 打开页面前 20 秒（页面用“x 分钟前”显示，不平移会显示成很多天前）
  const SHIFT = Math.max(0, Date.now() - Date.parse(DATA.generatedAt || 0) - 20000);
  const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
  function shiftTimes(v) {
    if (!SHIFT || v == null) return v;
    if (typeof v === 'string') return ISO.test(v) ? new Date(Date.parse(v) + SHIFT).toISOString() : v;
    if (Array.isArray(v)) { for (let i = 0; i < v.length; i++) v[i] = shiftTimes(v[i]); return v; }
    if (typeof v === 'object') { for (const k of Object.keys(v)) v[k] = shiftTimes(v[k]); }
    return v;
  }
  const body = (hash) => (hash == null ? undefined : shiftTimes(structuredClone(DATA.bodies[hash])));

  // ---------- 请求键：和 demo/record/keys.mjs 的 normKey 一致 ----------
  const apiPath = (pathname) => { const i = pathname.indexOf('/api/'); return i < 0 ? null : pathname.slice(i); };
  function normKey(method, pathname, params) {
    const pairs = [...params.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const q = pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
    return `${method.toUpperCase()} ${pathname}${q ? `?${q}` : ''}`;
  }
  const splitKey = (key) => { const [m, rest] = [key.slice(0, key.indexOf(' ')), key.slice(key.indexOf(' ') + 1)]; const [p, q = ''] = rest.split('?'); return { method: m, path: p, params: new URLSearchParams(q) }; };

  // ---------- 回放 ----------
  const scaledCache = new Map();
  function scaled(action) {
    if (scaledCache.has(action.id)) return scaledCache.get(action.id);
    let prev = 0; let acc = 0;
    const items = (action.timeline || []).map((e) => { const gap = Math.max(0, Math.min(MAX_GAP, e.t - prev)); prev = e.t; acc += gap; return { ...e, t2: acc }; });
    const out = { items, duration: acc + TAIL };
    scaledCache.set(action.id, out);
    return out;
  }
  const elapsed = () => (state.replay ? Date.now() - state.replay.startedAt : 0);
  let replayTimers = [];
  function clearTimers() { replayTimers.forEach(clearTimeout); replayTimers = []; }

  function scheduleReplay() {
    clearTimers();
    if (!state.replay) return;
    const action = actionById(state.replay.action);
    if (!action) { state.replay = null; save(); return; }
    const { items, duration } = scaled(action);
    const now = elapsed();
    for (const e of items) {
      if (e.kind !== 'live' || e.t2 < now) continue;
      replayTimers.push(setTimeout(() => emit(e.payload), e.t2 - now));
    }
    replayTimers.push(setTimeout(finishReplay, Math.max(0, duration - now)));
  }
  function finishReplay() {
    if (!state.replay) return;
    const action = actionById(state.replay.action);
    state.replay = null;
    if (action) { state.stage = action.to; if (!state.done.includes(action.id)) state.done.push(action.id); }
    save();
    clearTimers();
    emit({ kind: 'event', demo: true });
    emit({ kind: 'project', demo: true, projectId: DATA.project?.id });
    pingShell();
    notify();
  }
  // 顶栏的主机/任务胶囊平时 8 秒查一次；回放开始、结束时让它马上查
  const pingShell = () => setTimeout(() => document.dispatchEvent(new Event('visibilitychange')), 60);
  function startAction(action) {
    // 跳步：先把阶段拨到这个操作的起点
    if (state.replay) finishReplay();
    state.stage = action.from;
    if (!(action.timeline || []).length || !(action.jobs || []).length) {
      // 不建后台任务的操作（算价、保存、上传…）：真机上接口返回时数据已经改好，页面马上会重新读，所以直接进入下一阶段；
      // 录到的实时推送照样按顺序发出去，让页面刷新
      state.stage = action.to;
      if (!state.done.includes(action.id)) state.done.push(action.id);
      save();
      scaled(action).items.filter((e) => e.kind === 'live').forEach((e, i) => setTimeout(() => emit(e.payload), 120 + i * 60));
      pingShell();
      notify();
      return;
    }
    state.replay = { action: action.id, startedAt: Date.now() };
    save();
    scheduleReplay();
    setTimeout(pingShell, 1500);
    notify();
  }

  // ---------- 实时推送 ----------
  const sources = new Set();
  function emit(payload) {
    const event = { data: JSON.stringify(payload) };
    for (const s of sources) {
      try { s.onmessage?.(event); } catch (e) { console.error(e); }
      for (const fn of s._listeners.message || []) { try { fn(event); } catch (e) { console.error(e); } }
    }
  }
  class DemoEventSource {
    constructor(url, opts) {
      if (!apiPath(new URL(url, location.href).pathname)?.startsWith('/api/live')) return new RealEventSource(url, opts);
      this.url = String(url); this.readyState = 1; this.withCredentials = false; this._listeners = {}; this.onmessage = null; this.onerror = null; this.onopen = null;
      sources.add(this);
      setTimeout(() => this.onopen?.({}), 0);
    }
    addEventListener(type, fn) { (this._listeners[type] ||= []).push(fn); }
    removeEventListener(type, fn) { this._listeners[type] = (this._listeners[type] || []).filter((f) => f !== fn); }
    close() { this.readyState = 2; sources.delete(this); }
  }
  DemoEventSource.CONNECTING = 0; DemoEventSource.OPEN = 1; DemoEventSource.CLOSED = 2;
  window.EventSource = DemoEventSource;

  // ---------- GET 解析 ----------
  function currentStageId() { return state.replay ? actionById(state.replay.action)?.from || state.stage : state.stage; }
  /** 当前时刻 key 对应的 body hash：回放时间线里最近的一条，没有就用阶段快照。 */
  function hashFor(key) {
    const snap = stageById(currentStageId()).snapshot[key];
    if (!state.replay) return snap;
    const action = actionById(state.replay.action);
    if (!action) return snap;
    const now = elapsed();
    let hit; let first;
    for (const e of scaled(action).items) {
      if (e.kind !== 'get' || e.key !== key) continue;
      if (!first) first = e.body;
      if (e.t2 <= now) hit = e.body; else break;
    }
    // 任务刚建好、时间线还没走到它：先给最早的一份（排队中），不要 404
    return hit || snap || first;
  }
  function keysForPath(path) {
    const keys = new Set(Object.keys(stageById(currentStageId()).snapshot));
    if (state.replay) for (const e of scaled(actionById(state.replay.action)).items) if (e.kind === 'get') keys.add(e.key);
    return [...keys].filter((k) => splitKey(k).path === path);
  }
  /** 往后的阶段里找（跳步打开的页面，用最早出现的那份）。 */
  function laterHash(key, path) {
    const from = stageIndex(currentStageId());
    for (let i = from + 1; i < DATA.stages.length; i++) {
      const snap = DATA.stages[i].snapshot;
      if (snap[key]) return snap[key];
    }
    for (let i = from; i >= 0; i--) {
      const k = Object.keys(DATA.stages[i].snapshot).find((x) => splitKey(x).path === path);
      if (k) return DATA.stages[i].snapshot[k];
    }
    return null;
  }

  const firstArrayField = (obj) => (obj && typeof obj === 'object' ? Object.keys(obj).find((k) => Array.isArray(obj[k])) : null);
  function applyListParams(data, params, path) {
    if (!data || typeof data !== 'object') return data;
    // 任务日志：?after=
    if (Array.isArray(data.logs) && params.has('after')) {
      const after = Number(params.get('after')) || 0;
      data.logs = data.logs.filter((l) => Number(l.id) > after);
    }
    const field = firstArrayField(data);
    if (!field || field === 'logs') return data;
    let rows = data[field];
    const status = params.get('status');
    if (status && /\/api\/jobs$/.test(path)) { const set = new Set(status.split(',')); rows = rows.filter((r) => set.has(r.status)); }
    const pid = params.get('projectId');
    if (pid && /\/api\/(jobs|events)$/.test(path)) rows = rows.filter((r) => !r.projectId || r.projectId === pid);
    const level = params.get('level');
    if (level && /\/api\/events$/.test(path)) rows = rows.filter((r) => !r.level || r.level === level || (level === 'WARN' && r.level === 'ERROR'));
    const q = (params.get('q') || '').trim().toLowerCase();
    if (q) rows = rows.filter((r) => JSON.stringify(r).toLowerCase().includes(q));
    const total = rows.length;
    const offset = Number(params.get('offset')) || 0;
    const limit = Number(params.get('limit')) || 0;
    if (offset || limit) rows = rows.slice(offset, limit ? offset + limit : undefined);
    data[field] = rows;
    if (typeof data.total === 'number' && (q || status || pid || level)) data.total = total;
    return data;
  }
  function paramScore(a, b) { let s = 0; for (const [k, v] of b.entries()) if (a.get(k) === v) s += 2; else if (a.has(k)) s += 1; return s - Math.abs([...a.keys()].length - [...b.keys()].length) * 0.1; }

  function resolveGet(key, path, params) {
    let hash = hashFor(key);
    let derived = false;
    if (!hash) {
      // 同一路径换了参数：取最像的一份，再在本地筛选/分页
      const candidates = keysForPath(path);
      if (candidates.length) {
        const pick = candidates.map((k) => ({ k, s: paramScore(splitKey(k).params, params) })).sort((a, b) => b.s - a.s)[0].k;
        hash = hashFor(pick);
        derived = true;
      }
    }
    if (!hash) { hash = laterHash(key, path); derived = true; }
    if (!hash) return null;
    let data = body(hash);
    if (derived || params.has('after')) data = applyListParams(data, params, path);
    if (state.patches[key]) data = deepMerge(data, state.patches[key]);
    return data;
  }
  function deepMerge(a, b) {
    if (!a || typeof a !== 'object' || Array.isArray(a) || !b || typeof b !== 'object' || Array.isArray(b)) return structuredClone(b);
    const out = { ...a };
    for (const [k, v] of Object.entries(b)) out[k] = deepMerge(a[k], v);
    return out;
  }

  // ---------- 写操作 ----------
  function hintMatches(hint, reqBody) {
    if (!hint) return true;
    if (!reqBody || typeof reqBody !== 'object') return Object.keys(hint).length === 0;
    return Object.entries(hint).every(([k, v]) => (v && typeof v === 'object' ? hintMatches(v, reqBody[k]) : String(reqBody[k]) === String(v)));
  }
  function findAction(method, path, reqBody) {
    let cands = DATA.actions.filter((a) => a.match.method === method && a.match.path === path && hintMatches(a.match.bodyHint, reqBody));
    // 表单里选得和录制时不一样（比如链接类型选了“链接”而不是“视频链接”）：同一个接口、正好是下一步要做的，就按录制的走
    if (!cands.length && path !== '/api/jobs') cands = DATA.actions.filter((a) => a.match.method === method && a.match.path === path && a.from === state.stage && !state.replay);
    if (!cands.length) return null;
    const cur = stageIndex(state.stage);
    const hit = cands.find((a) => stageIndex(a.from) === cur) || cands.find((a) => stageIndex(a.from) > cur);
    if (hit) return hit;
    // 当前数据已经包含这一步（跳步过来的）：记成做过，不重放；真的做过第二次才提示
    const past = cands.find((a) => !state.done.includes(a.id));
    if (past) return { ...past, already: true };
    return { ...cands[cands.length - 1], again: true };
  }

  const userBody = () => {
    const s = body(stageById(state.stage).snapshot['GET /api/auth/status']) || DATA.user || {};
    return s;
  };
  const custom = [
    ['GET', /^\/api\/auth\/status$/, () => {
      const s = userBody();
      if (!state.loggedIn && /login\.html$/.test(location.pathname)) return { ...s, user: null, accountsEnabled: true, inviteRequired: false };
      return s;
    }],
    ['POST', /^\/api\/auth\/(login|register)$/, () => { state.loggedIn = true; save(); return { user: userBody().user }; }],
    ['POST', /^\/api\/auth\/logout$/, () => { state.loggedIn = false; save(); return { ok: true }; }],
    ['POST', /^\/api\/diag\/client$/, () => ({ ok: true })],
    ['GET', /^\/api\/health$/, (ctx) => {
      const data = resolveGet(ctx.key, ctx.path, ctx.params) || { ok: true };
      if (state.sim.egoDown) data.egoOk = false;
      return data;
    }],
    ['POST', /^\/api\/host\/ego\/launch$/, () => { state.sim.egoDown = false; save(); notify(); return { ok: true, launched: true }; }],
    ['POST', /^\/api\/host\/restart$/, () => { DEMO.toast('演示版：真机上服务会重启，几秒后自动恢复；正在跑的任务会标成“被中断”。'); return { ok: true }; }],
    ['POST', /^\/api\/seedream\/size$/, (ctx) => {
      const b = ctx.body || {};
      const q = { '1K': 1024, '1.5K': 1536, '2K': 2048 }[b.quality] || 1024;
      const [rw, rh] = String(b.ratio || '3:4').split(':').map(Number);
      const k = Math.sqrt((q * q) / ((rw || 3) * (rh || 4)));
      const w = Math.round(((rw || 3) * k) / 8) * 8; const h = Math.round(((rh || 4) * k) / 8) * 8;
      return { size: `${w}x${h}`, width: w, height: h, pixels: w * h };
    }],
  ];

  // 纯计算的接口（尺寸提示、提示词模板）：录过的请求直接给录到的结果
  const PURE = [...(DATA.extras?.pureCalls || []), ...(DATA.extras?.pagePosts || [])];
  const stable = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x));
  function pureCall(method, path, reqBody) {
    const same = PURE.filter((c) => c.method === method && c.path === path);
    if (!same.length) return null;
    const want = stable(reqBody ?? null);
    const fields = reqBody?.fields ? stable(reqBody.fields) : null;
    return same.find((c) => stable(c.body ?? null) === want)
      || (reqBody?.template && (same.find((c) => c.body?.template === reqBody.template && fields && stable(c.body?.fields) === fields) || same.find((c) => c.body?.template === reqBody.template)))
      || null;
  }

  async function handle(method, url, init) {
    const path = apiPath(url.pathname);
    const params = url.searchParams;
    const key = normKey(method, path, params);
    let reqBody = null;
    if (init?.body && typeof init.body === 'string') { try { reqBody = JSON.parse(init.body); } catch { reqBody = init.body; } }
    else if (init?.body instanceof FormData) { reqBody = Object.fromEntries([...init.body.entries()].map(([k, v]) => [k, typeof v === 'string' ? v : v?.name || 'file'])); }
    const ctx = { method, path, params, key, body: reqBody };

    if (state.sim.offline && !/\/api\/diag\//.test(path)) throw new TypeError('Failed to fetch');

    if (method !== 'GET') { const pc = pureCall(method, path, reqBody); if (pc) return { status: pc.status || 200, data: body(pc.response) }; }
    for (const [m, re, fn] of custom) if (m === method && re.test(path)) return { status: 200, data: await fn(ctx) };

    if (method === 'GET') {
      const data = resolveGet(key, path, params);
      if (data === null || data === undefined) { console.warn('[demo] 没有录制：', key); return { status: 404, data: { error: '演示数据里没有这一项（真机上会有）' } }; }
      return { status: 200, data };
    }

    const action = findAction(method, path, reqBody);
    if (action) {
      if (action.again) {
        DEMO.toast('演示：这一步已经做过了，这里重放录制时的返回结果，数据不再变化。');
      } else if (action.already) {
        state.done.push(action.id); save(); notify();
      } else {
        startAction(action);
      }
      return { status: action.status || 200, data: body(action.response) ?? { ok: true } };
    }
    return genericWrite(ctx);
  }

  const JOB_NAMES = { 'products.filter': '筛选', 'products.tag': '打标', 'grid.assign': '归格', 'funnel.run': '跑漏斗', 'echotik.collect': 'Echotik 榜单采集', 'competitors.collect': '以图搜款补竞品', 'competitors.python': '三步定价（Python）', 'assets.collect': '整理 TK 图片视频', 'brand.crawl': '抓品牌官网', 'brand.language': '算设计语言', 'brand.tag': '品牌商品打标', 'copy.generate': '写卖点文案' };
  /** 没录到的写操作：尽量给一个不让页面报错的回答，并说明是演示。 */
  function genericWrite(ctx) {
    const { method, path, body: b } = ctx;
    // 保存类操作：把改动记在本机，下次 GET 时叠加上去
    const m = path.match(/^\/api\/(selections|projects|brands|generations|products)\/([^/]+)(\/copy|\/tags)?$/);
    if (m && method === 'PUT' && b && typeof b === 'object') {
      const getKey = normKey('GET', `/api/${m[1]}/${m[2]}`, new URLSearchParams());
      const sub = m[3] === '/copy' ? { selection: { copy: b.copy ?? b } } : m[1] === 'selections' ? { selection: b } : m[1] === 'projects' ? { project: b } : null;
      if (sub) { state.patches[getKey] = deepMerge(state.patches[getKey] || {}, sub); save(); }
      DEMO.toast('演示版：改动只保存在这台电脑的浏览器里。');
      return { status: 200, data: { ok: true, ...(sub || {}) } };
    }
    if (method === 'POST' && path === '/api/jobs') {
      const type = b?.type || '';
      const chained = /^(products\.filter|products\.tag|grid\.assign|funnel\.run)$/.test(type);
      DEMO.toast(chained
        ? `演示里导入导出表时勾了「导入后自动推进」：筛选 → 打标 → 归格 → 漏斗已经跑过，采完详情又自动重跑了一次漏斗。真机上点这里会把「${JOB_NAMES[type] || type}」重新排队跑一遍。`
        : `演示版没有录制「${JOB_NAMES[type] || type || '这个任务'}」的运行过程；真机上它会排队执行，进度在“任务”页。`);
      return { status: 200, data: { job: { id: 'demo', type: b?.type || '', title: b?.type || '演示任务', status: 'done', progress: 1, total: 1 } } };
    }
    if (/\/(cancel)$/.test(path)) { DEMO.toast('演示版：真机上当前这一款采完就停；演示会按录制结果跑完。'); return { status: 200, data: { ok: true } }; }
    if (method === 'DELETE') { DEMO.toast('演示版：删除只做演示，刷新后还会出现。'); return { status: 200, data: { ok: true } }; }
    DEMO.toast('演示版：这个操作在演示里只做了模拟，没有真的执行。');
    return { status: 200, data: { ok: true } };
  }

  window.fetch = async function demoFetch(input, init = {}) {
    const raw = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
    const url = new URL(raw, location.href);
    if (url.origin !== location.origin || !apiPath(url.pathname)) return realFetch(input, init);
    const method = String(init.method || (typeof input === 'object' && input.method) || 'GET').toUpperCase();
    await new Promise((r) => setTimeout(r, 60 + Math.random() * 140));
    const { status, data } = await handle(method, url, init);
    return new Response(JSON.stringify(data ?? {}), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
  };

  // ---------- 图片：封面和生成图用本地画的示意图 ----------
  const hash32 = (s) => { let h = 2166136261; for (const c of String(s)) { h ^= c.codePointAt(0); h = Math.imul(h, 16777619); } return h >>> 0; };
  const SUITS = [['#1d1d1f', '#3a3a3c'], ['#1f3a5f', '#2d5a8c'], ['#0f6b5c', '#1f8f7a'], ['#e0574f', '#f07a6a'], ['#7a1f3d', '#a3335a'], ['#f2efe9', '#ffffff'], ['#2f4fd6', '#5470e8'], ['#c48a2c', '#dca74a'], ['#5b3f8f', '#7b5cb3'], ['#0c7a9c', '#2a9fc2']];
  const GROUNDS = [['#f5f5f7', '#e8e8ed'], ['#eef3f8', '#dde7f1'], ['#f7f2ec', '#ede3d6'], ['#eef5f1', '#dcebe3']];
  const svgUri = (svg) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  const SUIT_PATH = 'M118 70 L128 70 C132 112 168 112 172 70 L182 70 C186 120 200 150 196 190 C192 230 200 270 214 300 C190 318 168 330 158 352 L142 352 C132 330 110 318 86 300 C100 270 108 230 104 190 C100 150 114 120 118 70 Z';
  function suitGroup(seed, { x = 0, y = 0, s = 1 } = {}) {
    const [c1, c2] = SUITS[seed % SUITS.length];
    const pat = (seed >>> 4) % 4;
    const id = `p${seed % 100000}`;
    const fill = pat === 0 ? c1 : `url(#${id})`;
    const defs = pat === 1 ? `<pattern id="${id}" width="18" height="18" patternUnits="userSpaceOnUse"><rect width="18" height="18" fill="${c1}"/><rect width="18" height="7" fill="${c2}"/></pattern>`
      : pat === 2 ? `<pattern id="${id}" width="16" height="16" patternUnits="userSpaceOnUse"><rect width="16" height="16" fill="${c1}"/><circle cx="8" cy="8" r="3" fill="${c2}"/></pattern>`
        : pat === 3 ? `<pattern id="${id}" width="40" height="40" patternUnits="userSpaceOnUse"><rect width="40" height="40" fill="${c1}"/><path d="M0 30 Q10 20 20 30 T40 30" stroke="${c2}" stroke-width="4" fill="none"/><path d="M0 10 Q10 0 20 10 T40 10" stroke="${c2}" stroke-width="4" fill="none"/></pattern>` : '';
    return { defs, body: `<g transform="translate(${x} ${y}) scale(${s})"><path d="${SUIT_PATH}" fill="${fill}"/><path d="${SUIT_PATH}" fill="url(#shine)" opacity=".5"/><path d="M128 70 C132 112 168 112 172 70" fill="none" stroke="rgba(255,255,255,.35)" stroke-width="2"/></g>` };
  }
  const SHINE = '<linearGradient id="shine" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset=".35" stop-color="#fff" stop-opacity=".28"/><stop offset=".6" stop-color="#fff" stop-opacity="0"/></linearGradient>';
  function coverImage(id) {
    const seed = hash32(id);
    const [g1, g2] = GROUNDS[(seed >>> 8) % GROUNDS.length];
    const suit = suitGroup(seed);
    return svgUri(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 400" width="300" height="400"><defs>${SHINE}${suit.defs}<linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${g1}"/><stop offset="1" stop-color="${g2}"/></linearGradient></defs><rect width="300" height="400" fill="url(#bg)"/><ellipse cx="150" cy="372" rx="70" ry="8" fill="#000" opacity=".06"/>${suit.body}</svg>`);
  }
  function standIn(path, meta = {}) {
    const seed = hash32(path);
    const w = meta.w || 880; const h = meta.h || 1168;
    const label = meta.label || (meta.kind === 'compare' ? '对照图' : meta.kind === 'generation' ? 'Seedream 生成图' : '素材');
    const k = Math.min(w, h) / 400;
    const font = Math.max(14, Math.round(18 * k));
    if (meta.kind === 'compare') {
      const a = suitGroup(seed); const b = suitGroup(seed + 3);
      const sc = (h * 0.7) / 400; const half = w / 2;
      return svgUri(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}"><defs>${SHINE}${a.defs}${b.defs}</defs><rect width="${w}" height="${h}" fill="#f3f4ef"/><rect x="${half}" width="${half}" height="${h}" fill="#e9edf2"/>${a.body.replace('<g transform="translate(0 0) scale(1)">', `<g transform="translate(${half / 2 - 150 * sc} ${h * 0.12}) scale(${sc})">`)}${b.body.replace('<g transform="translate(0 0) scale(1)">', `<g transform="translate(${half + half / 2 - 150 * sc} ${h * 0.12}) scale(${sc})">`)}<text x="${half / 2}" y="${h - font * 1.6}" font-size="${font}" text-anchor="middle" font-family="-apple-system,PingFang SC,sans-serif" fill="#6e6e73">原款</text><text x="${half + half / 2}" y="${h - font * 1.6}" font-size="${font}" text-anchor="middle" font-family="-apple-system,PingFang SC,sans-serif" fill="#6e6e73">溶图定稿（演示）</text></svg>`);
    }
    const skies = [['#cfe8f7', '#f7efe2'], ['#e8dcf3', '#f8ece4'], ['#d5efe8', '#f3f0e6'], ['#f6e0d3', '#f4efe9']];
    const [s1, s2] = skies[seed % skies.length];
    const suit = suitGroup(seed >>> 3);
    const sc = (h * 0.62) / 400; const cx = w / 2;
    const fig = suit.body.replace('<g transform="translate(0 0) scale(1)">', `<g transform="translate(${cx - 150 * sc} ${h * 0.2}) scale(${sc})">`);
    const skin = ['#e9c4a6', '#c99573', '#f1d2bb', '#a8754f'][seed % 4];
    return svgUri(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}"><defs>${SHINE}${suit.defs}<linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${s1}"/><stop offset="1" stop-color="${s2}"/></linearGradient></defs><rect width="${w}" height="${h}" fill="url(#sky)"/><rect y="${h * 0.78}" width="${w}" height="${h * 0.22}" fill="#efe4d2"/><circle cx="${cx}" cy="${h * 0.15}" r="${h * 0.055}" fill="${skin}"/><rect x="${cx - h * 0.018}" y="${h * 0.19}" width="${h * 0.036}" height="${h * 0.04}" fill="${skin}"/><path d="M${cx - 92 * sc} ${h * 0.2 + 300 * sc} L${cx - 70 * sc} ${h * 0.93} L${cx - 40 * sc} ${h * 0.93} L${cx - 10 * sc} ${h * 0.2 + 352 * sc} Z M${cx + 92 * sc} ${h * 0.2 + 300 * sc} L${cx + 70 * sc} ${h * 0.93} L${cx + 40 * sc} ${h * 0.93} L${cx + 10 * sc} ${h * 0.2 + 352 * sc} Z" fill="${skin}"/><path d="M${cx - 34 * sc} ${h * 0.2 + 72 * sc} L${cx - 100 * sc} ${h * 0.2 + 200 * sc} L${cx - 84 * sc} ${h * 0.2 + 206 * sc} L${cx - 22 * sc} ${h * 0.2 + 90 * sc} Z M${cx + 34 * sc} ${h * 0.2 + 72 * sc} L${cx + 100 * sc} ${h * 0.2 + 200 * sc} L${cx + 84 * sc} ${h * 0.2 + 206 * sc} L${cx + 22 * sc} ${h * 0.2 + 90 * sc} Z" fill="${skin}"/><rect x="${cx - 52 * sc}" y="${h * 0.2 + 66 * sc}" width="${104 * sc}" height="${40 * sc}" rx="${14 * sc}" fill="${skin}"/>${fig}<rect x="0" y="${h - font * 2.4}" width="${w}" height="${font * 2.4}" fill="#000" opacity=".28"/><text x="${cx}" y="${h - font * 0.9}" font-size="${font}" text-anchor="middle" font-family="-apple-system,PingFang SC,sans-serif" fill="#fff">${label}（演示示意图）</text></svg>`);
  }
  function mapImage(src) {
    if (!src || typeof src !== 'string' || src.startsWith('data:') || src.startsWith('blob:')) return src;
    const cover = src.match(/^https?:\/\/demo\.invalid\/cover\/([^/?#.]+)/);
    if (cover) return coverImage(cover[1]);
    if (/^https?:\/\/demo\.invalid\//.test(src)) return coverImage(src);
    let u;
    try { u = new URL(src, location.href); } catch { return src; }
    const i = u.pathname.indexOf('/files/');
    if (u.origin === location.origin && i >= 0) {
      const p = decodeURI(u.pathname.slice(i));
      const meta = DATA.images?.[p] || DATA.images?.[u.pathname.slice(i)] || { kind: /generations/.test(p) ? 'generation' : 'asset' };
      return standIn(p, meta);
    }
    // 真实外链（TikTok CDN 等）在演示里打不开，统一换成示意封面
    if (/^https?:/.test(src) && u.origin !== location.origin) return coverImage(src);
    return src;
  }
  const srcDesc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
  Object.defineProperty(HTMLImageElement.prototype, 'src', { configurable: true, enumerable: true, get() { return srcDesc.get.call(this); }, set(v) { srcDesc.set.call(this, mapImage(v)); } });
  const setAttr = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function setAttribute(name, value) {
    if (this instanceof HTMLImageElement && String(name).toLowerCase() === 'src') value = mapImage(value);
    return setAttr.call(this, name, value);
  };

  // ---------- 浏览器对话框：演示环境里 confirm/prompt 会被拦，统一按“确认/默认值”处理 ----------
  window.confirm = (msg) => { setTimeout(() => DEMO.toast(`演示版自动确认：${String(msg).slice(0, 60)}`), 0); return true; };
  window.prompt = (msg, def) => { const v = def != null && def !== '' ? String(def) : (/几|多少|数量|最多/.test(String(msg)) ? '5' : 'demo123'); setTimeout(() => DEMO.toast(`演示版自动填写：${v}`), 0); return v; };
  window.alert = (msg) => setTimeout(() => DEMO.toast(String(msg)), 0);

  // ---------- 选文件：不弹系统对话框，直接放入示例文件 ----------
  const demoFiles = DATA.extras?.demoFiles || {};
  const pngBlob = (seed) => new Promise((resolve) => {
    const c = document.createElement('canvas'); c.width = 300; c.height = 400;
    const img = new Image();
    img.onload = () => { c.getContext('2d').drawImage(img, 0, 0); c.toBlob((b) => resolve(b || new Blob([''], { type: 'image/png' })), 'image/png'); };
    img.onerror = () => resolve(new Blob([''], { type: 'image/png' }));
    srcDesc.set.call(img, coverImage(`ref-${seed}`));
  });
  async function demoFileFor(input) {
    const accept = String(input.accept || '').toLowerCase();
    const n = input.multiple ? 2 : 1;
    const upKind = document.getElementById('upKind');
    if (upKind && input.closest('#detail')) {
      const names = [].concat(demoFiles.assetImages || []);
      const name = upKind.value === 'brand_image' ? names[1] : names[0];
      return [new File([await pngBlob(upKind.value === 'brand_image' ? 7 : 3)], name || `${upKind.value}.png`, { type: 'image/png' })];
    }
    if (/image/.test(accept) || /png|jpe?g|webp/.test(accept)) {
      const names = [].concat(demoFiles.refImages || demoFiles.images || []).filter(Boolean);
      const files = [];
      for (let i = 0; i < n; i++) files.push(new File([await pngBlob(i + 1)], names[i] || `参考图-${i + 1}.png`, { type: 'image/png' }));
      return files;
    }
    const onPage = (name) => location.pathname.endsWith(name);
    if (input.id === 'fileBrand' || (onPage('selections.html') && /csv/.test(accept))) {
      const name = input.id === 'fileBrand' ? demoFiles.brandCsv : demoFiles.competitorCsv;
      return [new File(['demo'], [].concat(name || '示例.csv')[0], { type: 'text/csv' })];
    }
    const name = [].concat(demoFiles.exportXlsx || demoFiles.export || '示例_EchoTik官方导出_一片式泳衣_50条.xlsx')[0];
    return [new File(['demo'], name, { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })];
  }
  document.addEventListener('click', async (e) => {
    const input = e.target instanceof HTMLInputElement && e.target.type === 'file' ? e.target : null;
    if (!input) return;
    e.preventDefault();
    try {
      const files = await demoFileFor(input);
      const dt = new DataTransfer();
      files.forEach((f) => dt.items.add(f));
      input.files = dt.files;
      DEMO.toast(`演示版：已自动选好示例文件「${files.map((f) => f.name).join('、')}」`);
      input.dispatchEvent(new Event('change', { bubbles: true }));
      input.dispatchEvent(new Event('input', { bubbles: true }));
    } catch (error) { DEMO.toast(`演示版：放入示例文件失败（${error.message}）`); }
  }, true);
  // 拖文件进来时也换成示例文件
  document.addEventListener('drop', (e) => {
    const zone = e.target.closest?.('[id=drop], .drop');
    if (!zone) return;
    const input = zone.querySelector('input[type=file]') || document.getElementById('fileImport');
    if (!input) return;
    e.preventDefault(); e.stopPropagation();
    input.click();
  }, true);

  // ---------- 链接：站内绝对路径改相对；下载类链接不真的下载 ----------
  const DOWNLOAD_NAMES = [[/dossier\.xlsx/, '资料包表格（dossier.xlsx）'], [/package\.zip/, '资料包压缩包（package.zip）'], [/detail\.xlsx/, 'EchoTik 详情表（4 个工作表：商品与覆盖、区间概览、每日销量、评论首页）'], [/diag\/export/, '诊断包（已打码的日志 zip）'], [/\.csv/, 'CSV 表格'], [/download=1|\/files\//, '图片原图']];
  document.addEventListener('click', (e) => {
    const a = e.target.closest?.('a[href]');
    if (!a || e.defaultPrevented) return;
    const href = a.getAttribute('href');
    if (!href || href.startsWith('#') || /^(https?:|mailto:|tel:)/.test(href) && !href.includes(location.host)) return;
    const u = new URL(href, location.href);
    if (u.origin !== location.origin) return;
    if (apiPath(u.pathname) || u.pathname.includes('/files/')) {
      e.preventDefault();
      const what = DOWNLOAD_NAMES.find(([re]) => re.test(href))?.[1] || '文件';
      if (/\/files\//.test(u.pathname) && /\.(png|jpe?g|webp)|generations/.test(u.pathname)) { const img = mapImage(href); DEMO.preview(img); return; }
      const dl = DATA.extras?.downloads || {};
      const p = apiPath(u.pathname);
      const meta = dl[normKey('GET', p, u.searchParams)] || Object.entries(dl).find(([k]) => splitKey(k).path === p)?.[1];
      DEMO.toast(meta ? `演示版不下载文件。真机上这里会下载「${meta.filename}」（${Math.max(1, Math.round(meta.bytes / 1024))} KB）：${what}` : `演示版不下载文件。真机上这里会下载：${what}`);
      return;
    }
    if (href.startsWith('/')) {
      e.preventDefault();
      const file = u.pathname === '/' || /\/index\.html$/.test(u.pathname) ? 'home.html' : u.pathname.split('/').pop();
      location.href = `${file}${u.search}${u.hash}`;
    }
  }, true);

  // ---------- 小工具 ----------
  const subscribers = new Set();
  function notify() { for (const fn of subscribers) { try { fn(state); } catch (e) { console.error(e); } } }
  const DEMO = {
    data: DATA,
    get state() { return state; },
    save,
    subscribe(fn) { subscribers.add(fn); return () => subscribers.delete(fn); },
    reset() { clearTimers(); state = fresh(); state.loggedIn = true; save(); notify(); },
    isDone: (id) => state.done.includes(id),
    replaying: () => (state.replay ? state.replay.action : null),
    stageReached(actionId) { const a = actionById(actionId); return a ? stageIndex(state.stage) >= stageIndex(a.to) : false; },
    /** 把数据直接拨到某个操作完成后的状态（向导“跳到这一步”用）。 */
    fastForward(actionId, { through = false } = {}) {
      const a = actionById(actionId);
      if (!a) return;
      clearTimers();
      state.replay = null;
      const target = through ? a.to : a.from;
      if (stageIndex(state.stage) < stageIndex(target)) {
        state.stage = target;
        for (const x of DATA.actions) if (stageIndex(x.to) <= stageIndex(target) && !state.done.includes(x.id)) state.done.push(x.id);
      }
      state.loggedIn = true;
      save(); notify();
    },
    setSim(name, on) { state.sim[name] = Boolean(on); save(); notify(); },
    coverImage, standIn, mapImage,
    toast(message) { if (window.TK?.toast) window.TK.toast(message); else console.info(message); },
    preview(src) {
      if (!window.TK) return;
      const img = window.TK.h('img', { style: { maxWidth: '100%', maxHeight: '70vh', display: 'block', margin: '0 auto', borderRadius: '12px' } });
      srcDesc.set.call(img, src);
      window.TK.modal('原图（演示示意图）', img, { width: 'min(720px, 92vw)' });
    },
    emit,
  };
  window.DEMO = DEMO;

  // 打开页面时：正在回放就接着放；已经放完就收尾
  if (state.replay) {
    const a = actionById(state.replay.action);
    if (!a || elapsed() >= scaled(a).duration) finishReplay(); else scheduleReplay();
  }
  // 从说明页进来时默认已登录（登录页除外）
  if (!/login\.html$/.test(location.pathname) && !state.loggedIn) { state.loggedIn = true; save(); }
})();
