/* 页面公共函数：接口、元素、提示框、格式化、实时推送、当前项目。每个页面先引用本文件，再引用 shell.js。 */
(() => {
  const TK = {};

  TK.api = async function api(path, { method = 'GET', body, form } = {}) {
    const opts = { method, headers: {} };
    if (form) opts.body = form;
    else if (body !== undefined) { opts.headers['content-type'] = 'application/json'; opts.body = JSON.stringify(body); }
    const res = await fetch(path, opts);
    if (res.status === 401) { location.href = `/login.html?next=${encodeURIComponent(location.pathname + location.search + location.hash)}`; throw new Error('需要登录'); }
    const text = await res.text();
    let data;
    try { data = text ? JSON.parse(text) : {}; } catch { data = { error: text }; }
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  };

  /** h('div.cls#id', {attrs}, ...children) */
  TK.h = function h(tag, attrs = {}, ...children) {
    const [name, ...rest] = String(tag).split(/(?=[.#])/);
    const el = document.createElement(name || 'div');
    for (const part of rest) {
      if (part.length < 2) continue; // 'span.tag.' 这种空类名直接跳过
      if (part[0] === '.') el.classList.add(part.slice(1)); else if (part[0] === '#') el.id = part.slice(1);
    }
    if ((attrs || attrs === 0) && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) { children.unshift(attrs); attrs = {}; }
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'html') el.innerHTML = v;
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
      else if (k === 'value') el.value = v; // textarea 不认 value 属性，只认属性值
      else if (k in el && typeof v !== 'string') el[k] = v;
      else el.setAttribute(k, v === true ? '' : String(v));
    }
    for (const child of children.flat(Infinity)) {
      if (child == null || child === false) continue;
      el.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return el;
  };
  TK.$ = (sel, root = document) => root.querySelector(sel);
  TK.$$ = (sel, root = document) => [...root.querySelectorAll(sel)];

  let toastTimer = null;
  TK.toast = function toast(message, { error = false } = {}) {
    let el = document.getElementById('tkToast');
    if (!el) { el = TK.h('div.toast#tkToast', { role: 'status', 'aria-live': 'polite' }); document.body.append(el); el.addEventListener('mouseenter', () => clearTimeout(toastTimer)); el.addEventListener('mouseleave', () => { toastTimer = setTimeout(() => el.classList.remove('show'), 2500); }); }
    el.textContent = String(message);
    el.classList.toggle('error', Boolean(error));
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), Math.min(20000, 2500 + String(message).length * 60));
  };
  TK.fail = (error) => TK.toast(error?.message || String(error), { error: true });

  /** 按钮点击：执行期间禁用，出错弹提示。 */
  TK.act = (button, fn) => async (event) => {
    const el = button || event?.currentTarget;
    if (el) el.disabled = true;
    try { return await fn(event); } catch (error) { TK.fail(error); } finally { if (el) el.disabled = false; }
  };

  const nf = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
  TK.num = (n) => (n == null || n === '' || Number.isNaN(Number(n)) ? '–' : nf.format(Number(n)));
  TK.money = (n) => (n == null || n === '' ? '–' : `$${nf.format(Number(n))}`);
  TK.compact = (n) => {
    if (n == null || n === '') return '–';
    const v = Number(n);
    if (Math.abs(v) >= 1e4) return `${nf.format(Math.round(v / 100) / 100)}万`;
    return nf.format(v);
  };
  TK.time = (iso) => {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    const pad = (x) => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  TK.ago = (iso) => {
    if (!iso) return '';
    const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
    if (s < 60) return `${s} 秒前`;
    if (s < 3600) return `${Math.round(s / 60)} 分钟前`;
    if (s < 86400) return `${Math.round(s / 3600)} 小时前`;
    return TK.time(iso);
  };
  TK.STATE = { todo: '未开始', partial: '进行中', done: '已完成', running: '运行中', blocked: '待人工处理' };
  TK.JOB = { queued: '排队中', running: '运行中', done: '已完成', failed: '失败', canceled: '已取消', blocked: '待人工处理', interrupted: '被中断' };
  TK.jobTone = (s) => ({ done: 'green', running: 'violet', queued: 'blue', failed: 'red', blocked: 'red', interrupted: 'orange', canceled: '' }[s] || '');
  TK.tierTone = (t) => (/^A/.test(t || '') ? 'green' : /^B/.test(t || '') ? 'blue' : /^C/.test(t || '') ? 'orange' : 'red');
  TK.destTone = (d) => ({ 稳妥款: 'green', 可做款: 'blue', 待供应链审查: 'violet', 保留: 'green', 观察池: 'orange', 淘汰: 'red', 出局: 'red' }[d] || '');

  /**
   * 实时推送，回调按 kind 分发。
   * 同一个浏览器里的所有工作台标签页只开一条实时连接：浏览器对同一台主机最多同时开 6 条连接，
   * 以前每个标签页各占一条长连接，开到第 6 个标签页，所有页面的请求都排不上队，页面卡住并提示“连不上主机”。
   * 现在由抢到锁（Web Locks）的那一页负责连，收到的推送用 BroadcastChannel 转给其他标签页；
   * 这一页关掉或跳走，锁自动放开，下一页接手。不支持的浏览器退回：页面切到后台就断开，回到前台再连。
   */
  const listeners = new Set();
  let liveStarted = false;
  const dispatch = (payload) => { for (const l of listeners) { try { l(payload); } catch (e) { console.error(e); } } };
  function startLive() {
    if (liveStarted) return;
    liveStarted = true;
    let channel = null;
    try { channel = new BroadcastChannel('tk-live'); channel.onmessage = (e) => dispatch(e.data); } catch { channel = null; }
    const connect = () => {
      const source = new EventSource('/api/live');
      source.onmessage = (event) => {
        let payload = null;
        try { payload = JSON.parse(event.data); } catch { return; }
        dispatch(payload);
        try { channel?.postMessage(payload); } catch { /* ignore */ }
      };
      return source;
    };
    // 退回方案：各页自己连，但藏到后台就断开，把连接名额让出来
    let fallback = false;
    const ownConnection = () => {
      if (fallback) return;
      fallback = true;
      let source = document.hidden ? null : connect();
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) { source?.close(); source = null; } else if (!source) source = connect();
      });
    };
    if (!channel || !navigator.locks?.request) { ownConnection(); return; }
    // 负责连的那一页：一直拿着锁，直到页面关掉、跳走或被浏览器冻结；其他页排队等锁
    let release = null;
    let waiting = false;
    const lead = () => {
      if (waiting || release || fallback) return;
      waiting = true;
      navigator.locks.request('tk-live', () => {
        waiting = false;
        return new Promise((resolve) => {
          const source = connect();
          release = () => { source.close(); release = null; resolve(); };
        });
      }).catch(() => { waiting = false; if (!release) ownConnection(); });
    };
    lead();
    document.addEventListener('freeze', () => release?.());
    document.addEventListener('resume', () => { if (!release) lead(); });
    window.addEventListener('pagehide', () => release?.());
    window.addEventListener('pageshow', (e) => { if (e.persisted && !release) lead(); });
  }
  TK.live = function live(fn) {
    listeners.add(fn);
    startLive();
    return () => listeners.delete(fn);
  };
  /** 合并短时间内的多次刷新。 */
  TK.debounce = (fn, ms = 400) => { let t = null; return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); }; };
  /** 先筛选、再合并：一串推送里只要有一条相关，就在安静下来后刷新一次。 */
  TK.onLive = (filter, fn, ms = 500) => {
    const run = TK.debounce(fn, ms);
    return TK.live((event) => { if (filter(event)) run(event); });
  };

  // 当前项目：存在 URL（?project=）和本机 localStorage
  TK.projectId = () => new URLSearchParams(location.search).get('project') || (() => { try { return localStorage.getItem('tkf:project') || ''; } catch { return ''; } })();
  TK.setProject = (id) => {
    try { localStorage.setItem('tkf:project', id); } catch { /* ignore */ }
    const u = new URL(location.href);
    u.searchParams.set('project', id);
    history.replaceState(null, '', u);
    window.dispatchEvent(new CustomEvent('tk:project', { detail: id }));
  };
  /** 项目下拉框：挂到 container 里，选中后触发 tk:project。 */
  TK.projectPicker = async function projectPicker(container) {
    const { projects } = await TK.api('/api/projects');
    const current = TK.projectId();
    const select = TK.h('select', { style: { maxWidth: '320px' }, onchange: () => TK.setProject(select.value) },
      projects.length ? null : TK.h('option', { value: '' }, '还没有项目，先到首页新建'),
      projects.map((p) => TK.h('option', { value: p.id, selected: p.id === current }, `${p.name}${p.category ? ` · ${p.category}` : ''}`)));
    container.replaceChildren(TK.h('label.inline', '项目', select));
    if (projects.length && !projects.some((p) => p.id === current)) TK.setProject(projects[0].id);
    else if (current) TK.setProject(current);
    return projects;
  };

  TK.modal = function modal(title, body, { width } = {}) {
    const close = () => back.remove();
    const box = TK.h('div.modal', { style: width ? { width } : null, role: 'dialog', 'aria-modal': 'true', 'aria-label': typeof title === 'string' ? title : null }, TK.h('header', TK.h('h2', title), TK.h('button.btn.small', { onclick: close }, '关闭')), body);
    const back = TK.h('div.modal-back', { onclick: (e) => { if (e.target === back) close(); } }, box);
    document.body.append(back);
    document.addEventListener('keydown', function esc(e) { if (e.key === 'Escape') { close(); document.removeEventListener('keydown', esc); } });
    return { close, box };
  };

  /** 启动一个后台任务。 */
  TK.runJob = async (type, { projectId = TK.projectId(), params = {}, chain = false } = {}) => {
    const { job } = await TK.api('/api/jobs', { method: 'POST', body: { type, projectId, params, chain } });
    TK.toast(`已排队：${job.title}${chain ? '（完成后自动推进下一步）' : ''}`);
    return job;
  };

  /** 进度条 + 状态。 */
  TK.jobLine = (job) => {
    if (!job) return null;
    const pct = job.total ? Math.round((job.progress / job.total) * 100) : (job.status === 'done' ? 100 : 0);
    return TK.h('div.col', { style: { gap: '3px' } },
      TK.h('div.row.small', TK.h(`span.tag.${TK.jobTone(job.status)}`, TK.JOB[job.status] || job.status), TK.h('span.grow', job.title), TK.h('a', { href: `/jobs.html?id=${job.id}` }, '日志')),
      ['running', 'queued'].includes(job.status) ? TK.h('div.progress', TK.h('i', { style: { width: `${pct}%` } })) : null,
      job.message ? TK.h('div.small.muted', job.message) : null);
  };

  /** 浏览器里缩图：长边超过 maxSide 或文件 ≥2MB 时缩到 maxSide，白底 JPEG（和 8099 的参考图策略一致）。 */
  TK.shrinkImage = async function shrinkImage(file, { maxSide = 1600, quality = 0.85 } = {}) {
    if (!/^image\/(png|jpe?g|webp|bmp|gif)$/i.test(file.type) || file.size < 1024 * 1024) return file;
    const bitmap = await createImageBitmap(file).catch(() => null);
    if (!bitmap) return file;
    const long = Math.max(bitmap.width, bitmap.height);
    if (long <= maxSide && file.size < 2 * 1024 * 1024) return file;
    const k = Math.min(1, maxSide / long);
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * k);
    canvas.height = Math.round(bitmap.height * k);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', quality));
    return blob ? new File([blob], file.name.replace(/\.\w+$/, '.jpg'), { type: 'image/jpeg' }) : file;
  };

  TK.imgFallback = (img) => { img.onerror = null; img.src = 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="60" height="80"><rect width="60" height="80" fill="%238e8e93" fill-opacity=".14"/><text x="30" y="44" font-size="10" font-family="-apple-system,PingFang SC,sans-serif" text-anchor="middle" fill="%238e8e93">无图</text></svg>'; };
  TK.img = (src, cls = 'thumb', fallback = '') => TK.h(`img.${cls}`, { src: src || fallback || '', loading: 'lazy', referrerpolicy: 'no-referrer', onerror: (e) => { if (fallback && src && e.target.getAttribute('src') !== fallback) e.target.src = fallback; else TK.imgFallback(e.target); } });
  /** 商品封面：先用存在主机上的那张（Echotik 的封面链接约 24 小时就失效），读不到再用原链接。 */
  TK.coverImg = (p, cls = 'thumb') => (p?.cover_file ? TK.img(`/files/${p.cover_file.split('/').map(encodeURIComponent).join('/')}`, cls, p.cover_url) : TK.img(p?.cover_url, cls));

  const GATE_META = {
    step3: { no: '①', title: '第 3 步报告审核 · 确认进入第 4 步的款', nextLabel: '进入第 4 步漏斗', analyzeUrl: (pid) => `/api/projects/${pid}/step3/analyze` },
    step4: { no: '②', title: '第 4 步打样报告审核 · 确认送进第 5 步查竞品的款', nextLabel: '建打样单并跑第 5 步', analyzeUrl: (pid) => `/api/projects/${pid}/step4/analyze?brandId=matrix` },
    step5: { no: '③', title: '第 5 步定价报告审核 · 确认 Go 款进入第 6 步素材', nextLabel: '进入第 6 步整理素材', analyzeUrl: null },
  };

  /** 三处闸门开关条（第 3 / 4 / 5 步：人工审核 ⇄ 自动放行）。 */
  TK.gateSwitchBar = function gateSwitchBar(projectId, gates = {}, onChange) {
    const cur = { step3: gates.step3 === 'auto' ? 'auto' : 'manual', step4: gates.step4 === 'auto' ? 'auto' : 'manual', step5: gates.step5 === 'auto' ? 'auto' : 'manual' };
    const allAuto = cur.step3 === 'auto' && cur.step4 === 'auto' && cur.step5 === 'auto';
    const save = async (patch) => {
      const next = { ...cur, ...patch };
      await TK.api(`/api/projects/${projectId}/workflow/gates`, { method: 'PUT', body: { gates: next } });
      TK.toast(`闸门设置已保存：第3步${next.step3 === 'auto' ? '自动' : '人工'} · 第4步${next.step4 === 'auto' ? '自动' : '人工'} · 第5步${next.step5 === 'auto' ? '自动' : '人工'}`);
      onChange?.();
    };
    const pill = (key, label) => {
      const isAuto = cur[key] === 'auto';
      return TK.h(`button.tag.${isAuto ? 'green' : 'orange'}`, {
        type: 'button',
        style: { cursor: 'pointer', border: 0 },
        title: `点击切换${label}：当前为${isAuto ? '自动放行' : '人工审核（停下来等你勾选）'}`,
        onclick: TK.act(null, () => save({ [key]: isAuto ? 'manual' : 'auto' })),
      }, `${label}：${isAuto ? '自动放行' : '人工审核'}`);
    };
    return TK.h('div.row', { style: { gap: '8px', flexWrap: 'wrap', marginTop: '8px' } },
      TK.h('span.small.muted', '阶段闸门：'),
      pill('step3', '第3步'),
      pill('step4', '第4步'),
      pill('step5', '第5步'),
      TK.h('button.btn.small.ghost', {
        type: 'button',
        onclick: TK.act(null, () => save(allAuto ? { step3: 'manual', step4: 'manual', step5: 'manual' } : { step3: 'auto', step4: 'auto', step5: 'auto' })),
      }, allAuto ? '切回全部人工审核' : '一键切全自动'));
  };

  /**
   * 阶段审核闸门面板：当流程停在 waiting_approval 时展示报告链接、AI 摘要与逐款勾选列表。
   * onlyGate 指定 'step3' | 'step4' | 'step5' 时，仅在当前闸门匹配该步骤时展示。
   */
  TK.mountGatePanel = async function mountGatePanel(container, { projectId = TK.projectId(), onlyGate = '', onChange } = {}) {
    if (!container || !projectId) return null;
    let data;
    try { data = await TK.api(`/api/projects/${projectId}/workflow/gate-items`); } catch { container.classList.add('hidden'); return null; }
    const flow = data?.flow;
    const gate = flow?.status === 'waiting_approval' ? (flow.gate || data.gate) : '';
    if (!gate || (onlyGate && gate !== onlyGate)) {
      container.classList.add('hidden');
      container.replaceChildren();
      return data;
    }
    const meta = GATE_META[gate] || { no: '', title: `阶段审核（${gate}）`, nextLabel: '确认并继续' };
    const items = Array.isArray(data.items) ? data.items : [];
    const selected = new Set(items.filter((x) => x.checked !== false).map((x) => String(x.id)));
    const ai = data.aiAnalysis;

    const btnConfirm = TK.h('button.btn.primary', { type: 'button' }, '');
    const countLabel = TK.h('span.small.muted', '');
    const syncBtn = () => {
      const n = selected.size;
      countLabel.textContent = `已选 ${n} / ${items.length} 款`;
      btnConfirm.textContent = gate === 'step5' && n === 0 ? '本轮 0 款 Go，结束流程' : `确认选中 ${n} 款，${meta.nextLabel} →`;
      btnConfirm.disabled = gate !== 'step5' && n === 0;
    };
    btnConfirm.onclick = TK.act(btnConfirm, async () => {
      const ids = items.map((x) => String(x.id)).filter((id) => selected.has(id));
      await TK.api(`/api/projects/${projectId}/workflow/approve`, { method: 'POST', body: { gate, approvedIds: ids } });
      TK.toast(ids.length ? `已放行 ${ids.length} 款，流程继续推进` : '已确认本轮 0 款 Go，流程结束');
      onChange?.();
    });

    const checkboxes = [];
    const listBox = TK.h('div.col', { style: { gap: '6px', maxHeight: '360px', overflowY: 'auto', marginTop: '10px' } },
      items.length ? items.map((item) => {
        const id = String(item.id);
        const cb = TK.h('input', {
          type: 'checkbox',
          checked: selected.has(id),
          onchange: () => { if (cb.checked) selected.add(id); else selected.delete(id); syncBtn(); },
        });
        checkboxes.push({ cb, id, item });
        return TK.h('div.row', {
          style: {
            padding: '8px 10px', borderRadius: '10px', background: 'var(--fill-soft)',
            alignItems: 'center', gap: '10px', flexWrap: 'wrap',
          },
        },
        cb,
        item.cover_file || item.cover_url ? TK.coverImg(item, 'thumb') : null,
        TK.h('div.grow', { style: { minWidth: '180px' } },
          TK.h('div.row.small', { style: { gap: '6px' } },
            item.code ? TK.h('b', item.code) : null,
            item.url ? TK.h('a', { href: item.url, target: '_blank', rel: 'noreferrer' }, String(item.title || id).slice(0, 72)) : TK.h('b', String(item.title || id).slice(0, 72)),
            item.tag ? TK.h(`span.tag.${item.tag === 'No-Go' ? 'red' : /(稳妥|正式|Go|已出报告)/.test(item.tag) ? 'green' : 'blue'}`, item.tag) : null),
          TK.h('div.small.muted', `${item.price != null ? TK.money(item.price) : ''}${item.gmv != null ? ` · 30天 ${TK.money(item.gmv)}` : ''}${item.sub ? ` · ${item.sub}` : ''}`)),
        item.reportUrl ? TK.h('div.row', { style: { gap: '4px' } },
          TK.h('a.btn.small', { href: item.reportUrl, target: '_blank', rel: 'noreferrer' }, '看定价报告'),
          item.xlsxUrl ? TK.h('a.btn.small.ghost', { href: item.xlsxUrl }, 'Excel') : null) : null);
      }) : [TK.h('div.empty', '当前闸门暂无可勾选款项')]);
    syncBtn();

    const aiBox = ai?.summary ? TK.h('div.notice.blue', { style: { marginTop: '10px' } },
      TK.h('div.row.small', { style: { marginBottom: '4px' } },
        TK.h('b', 'AI 报告分析摘要'),
        TK.h('span.tag', ai.source === 'llm' ? `本地大模型 · ${ai.model || ''}` : '规则引擎摘要'),
        ai.generatedAt ? TK.h('span.muted', TK.time(ai.generatedAt)) : null),
      TK.h('p', { style: { margin: '4px 0 0', fontSize: '13px', lineHeight: '1.6' } }, ai.summary),
      Array.isArray(ai.highlights) && ai.highlights.length ? TK.h('ul.small', { style: { margin: '6px 0 0', paddingLeft: '1.2em' } }, ai.highlights.slice(0, 4).map((x) => TK.h('li', x))) : null,
      Array.isArray(ai.risks) && ai.risks.length ? TK.h('div.small', { style: { marginTop: '6px', color: 'var(--orange-text)' } }, `风险提示：${ai.risks.slice(0, 3).join('；')}`) : null) : null;

    container.classList.remove('hidden');
    container.replaceChildren(
      TK.h('header',
        TK.h('div',
          TK.h('div.row', TK.h('span.state.blocked', `待你审核 · 闸门 ${meta.no}`), TK.h('h2', { style: { margin: 0 } }, meta.title)),
          TK.h('p', flow.message || '先看报告与 AI 分析，再勾选要进入下一轮的款。')),
        TK.h('div.actions',
          data.reportUrl ? TK.h('a.btn.small.primary', { href: data.reportUrl, target: '_blank', rel: 'noreferrer' }, '查看完整报告') : null,
          data.xlsxUrl ? TK.h('a.btn.small', { href: data.xlsxUrl }, '导出 Excel') : null,
          meta.analyzeUrl ? TK.h('button.btn.small', {
            type: 'button',
            onclick: TK.act(null, async () => {
              const r = await TK.api(meta.analyzeUrl(projectId), { method: 'POST', body: { force: true } });
              TK.toast(`AI 分析已更新（${r.analysis?.source === 'llm' ? '本地大模型' : '规则引擎'}）`);
              TK.mountGatePanel(container, { projectId, onlyGate, onChange });
            }),
          }, ai ? '重算 AI 分析' : '生成 AI 分析') : null)),
      TK.gateSwitchBar(projectId, data.gates, () => {
        TK.mountGatePanel(container, { projectId, onlyGate, onChange });
        onChange?.();
      }),
      aiBox,
      TK.h('div.row', { style: { marginTop: '12px', gap: '8px', flexWrap: 'wrap' } },
        TK.h('button.btn.small.ghost', { type: 'button', onclick: () => { checkboxes.forEach(({ cb, id }) => { cb.checked = true; selected.add(id); }); syncBtn(); } }, '全选'),
        TK.h('button.btn.small.ghost', { type: 'button', onclick: () => { checkboxes.forEach(({ cb, id }) => { cb.checked = false; selected.delete(id); }); syncBtn(); } }, '全不选'),
        countLabel,
        TK.h('span.grow'),
        btnConfirm),
      listBox);
    return data;
  };

  window.TK = TK;
})();
