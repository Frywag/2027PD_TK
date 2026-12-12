/* 演示向导面板：每个页面右下角。按 TKDEMO_TOUR 一步步带着走，指出要点的按钮，
   操作做完自动打勾；可以跳步（数据直接变成那一步做完前的样子）、模拟异常、重置。 */
(() => {
  const DEMO = window.DEMO;
  const TOUR = window.TKDEMO_TOUR || [];
  if (!DEMO || !TOUR.length) return;
  const { h } = window.TK;
  const known = new Set(DEMO.data.actions.map((a) => a.id));
  const steps = TOUR.map((s, i) => ({ ...s, n: i + 1, actions: (s.actions || []).filter((a) => known.has(a)), needs: s.needs && known.has(s.needs) ? s.needs : null }));
  const page = location.pathname.split('/').pop() || 'home.html';
  const pid = DEMO.data.project?.id || '';
  const sel = DEMO.data.actions.map((a) => a.match?.bodyHint?.selectionId).find(Boolean) || '';
  const narrow = () => window.matchMedia('(max-width: 760px)').matches;

  const style = document.createElement('style');
  style.textContent = `
    #tkDemo{position:fixed;right:max(16px,env(safe-area-inset-right,0px));bottom:max(16px,env(safe-area-inset-bottom,0px));z-index:1500;width:372px;max-width:calc(100vw - 32px);max-height:min(78vh,720px);display:flex;flex-direction:column;background:var(--elevated);color:var(--text);border-radius:20px;box-shadow:var(--shadow-overlay);font-size:13px;line-height:1.5;overflow:hidden}
    #tkDemo.min{width:auto;max-height:none;border-radius:980px}
    #tkDemo.left{right:auto;left:max(16px,env(safe-area-inset-left,0px))}
    #tkDemo .dm-head{display:flex;align-items:center;gap:8px;padding:12px 12px 10px 16px;border-bottom:1px solid var(--hairline)}
    #tkDemo.min .dm-head{border-bottom:0;padding:6px 6px 6px 14px;cursor:pointer}
    #tkDemo .dm-badge{display:inline-flex;align-items:center;height:20px;padding:0 8px;border-radius:980px;background:var(--orange-fill);color:var(--orange-text);font-size:11px;font-weight:600;letter-spacing:.02em;white-space:nowrap}
    #tkDemo .dm-head b{font-size:13px;font-weight:600;white-space:nowrap}
    #tkDemo .dm-head .sp{flex:1}
    #tkDemo .dm-x{height:26px;min-width:26px;padding:0 10px;border:0;border-radius:980px;background:var(--fill);color:var(--text);font-size:12px;cursor:pointer}
    #tkDemo .dm-x:hover{background:var(--fill-hover)}
    #tkDemo .dm-body{overflow:auto;padding:14px 16px 4px;display:flex;flex-direction:column;gap:12px}
    #tkDemo.min .dm-body,#tkDemo.min .dm-foot{display:none}
    #tkDemo .dm-phase{font-size:11px;font-weight:600;letter-spacing:.04em;color:var(--text-3)}
    #tkDemo h3{margin:2px 0 0;font-size:17px;line-height:1.3;font-weight:600;letter-spacing:-.01em;text-wrap:balance}
    #tkDemo .dm-sec{display:flex;flex-direction:column;gap:4px}
    #tkDemo .dm-sec>span{font-size:11px;font-weight:600;color:var(--text-2)}
    #tkDemo ol,#tkDemo ul{margin:0;padding-left:18px;display:flex;flex-direction:column;gap:3px}
    #tkDemo .dm-real{padding:10px 12px;border-radius:12px;background:var(--fill-soft);box-shadow:inset 0 0 0 1px var(--hairline);color:var(--text-2)}
    #tkDemo .dm-real b{color:var(--text);font-weight:600}
    #tkDemo .dm-state{display:flex;align-items:center;gap:8px;padding:8px 12px;border-radius:12px;font-weight:500}
    #tkDemo .dm-state.ok{background:var(--green-fill);color:var(--green-text)}
    #tkDemo .dm-state.run{background:var(--blue-fill);color:var(--blue-text)}
    #tkDemo .dm-state.go{background:var(--accent-tint);color:var(--accent)}
    #tkDemo .dm-state i{width:8px;height:8px;border-radius:50%;background:currentColor;flex:none}
    #tkDemo .dm-state.run i{animation:tkdemo-blink 1s ease-in-out infinite}
    #tkDemo .dm-acts{display:flex;flex-direction:column;gap:4px;margin:0;padding:0;list-style:none}
    #tkDemo .dm-acts li{display:flex;align-items:center;gap:8px}
    #tkDemo .dm-acts li::before{content:"";width:14px;height:14px;border-radius:50%;box-shadow:inset 0 0 0 1.5px var(--separator);flex:none}
    #tkDemo .dm-acts li.done{color:var(--text-2)}
    #tkDemo .dm-acts li.done::before{background:var(--green-solid) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 14 14'%3E%3Cpath d='M4 7.2 6 9.2 10 5' fill='none' stroke='white' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E") center/14px no-repeat;box-shadow:none}
    #tkDemo .dm-acts li.now{font-weight:600}
    #tkDemo .dm-acts li.now::before{box-shadow:inset 0 0 0 4px var(--accent)}
    #tkDemo pre{margin:0;padding:10px 12px;border-radius:12px;background:var(--code-bg);color:var(--code-text);font:12px/1.5 var(--font-mono);white-space:pre-wrap;word-break:break-all;max-height:260px;overflow:auto}
    #tkDemo .dm-foot{display:flex;flex-direction:column;gap:10px;padding:12px 16px 14px;border-top:1px solid var(--hairline)}
    #tkDemo .dm-nav{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
    #tkDemo .dm-nav .sp{flex:1}
    #tkDemo .dm-btn{height:30px;padding:0 14px;border:0;border-radius:980px;background:var(--fill);color:var(--text);font-size:13px;font-weight:500;cursor:pointer;white-space:nowrap}
    #tkDemo .dm-btn:hover{background:var(--fill-hover)}
    #tkDemo .dm-btn.pri{background:var(--accent-fill);color:#fff}
    #tkDemo .dm-btn.pri:hover{background:var(--accent-fill-hover)}
    #tkDemo .dm-btn.pulse{animation:tkdemo-ring 1.6s ease-out infinite}
    #tkDemo .dm-btn:disabled{opacity:.4;cursor:default}
    #tkDemo :is(.dm-btn,.dm-x,summary,a):focus-visible{outline:none;box-shadow:0 0 0 1.5px var(--accent),0 0 0 4.5px var(--ring)}
    #tkDemo details{border-radius:12px;background:var(--fill-soft);box-shadow:inset 0 0 0 1px var(--hairline)}
    #tkDemo summary{padding:8px 12px;cursor:pointer;font-weight:500;color:var(--text-2);border-radius:12px}
    #tkDemo .dm-list{display:flex;flex-direction:column;padding:0 6px 8px;max-height:220px;overflow:auto}
    #tkDemo .dm-list button{display:flex;gap:8px;align-items:baseline;width:100%;padding:5px 8px;border:0;border-radius:8px;background:none;color:var(--text);font-size:12.5px;text-align:left;cursor:pointer}
    #tkDemo .dm-list button:hover{background:var(--fill)}
    #tkDemo .dm-list button.on{background:var(--accent-tint);color:var(--accent);font-weight:600}
    #tkDemo .dm-list button em{font-style:normal;color:var(--text-3);font-variant-numeric:tabular-nums;min-width:18px}
    #tkDemo .dm-list button.done em{color:var(--green-text)}
    #tkDemo .dm-more{display:flex;flex-direction:column;gap:10px;padding:4px 12px 12px;border-top:1px solid var(--hairline)}
    #tkDemo .dm-sim{display:flex;flex-wrap:wrap;gap:6px;align-items:center;color:var(--text-2);font-size:12px}
    #tkDemo .dm-sim label{display:inline-flex;align-items:center;gap:6px;height:26px;padding:0 10px;border-radius:980px;background:var(--fill);cursor:pointer;color:var(--text)}
    #tkDemo .dm-sim input{margin:0;accent-color:var(--accent)}
    #tkDemo .dm-sim a{color:var(--link);text-decoration:none;margin-left:auto}
    .tkdemo-target{outline:2.5px solid var(--accent) !important;outline-offset:3px !important;border-radius:10px;animation:tkdemo-target 1.6s ease-out infinite}
    @keyframes tkdemo-target{0%{box-shadow:0 0 0 0 var(--ring)}70%{box-shadow:0 0 0 12px rgba(0,0,0,0)}100%{box-shadow:0 0 0 0 rgba(0,0,0,0)}}
    @keyframes tkdemo-ring{0%{box-shadow:0 0 0 0 var(--ring)}70%{box-shadow:0 0 0 10px rgba(0,0,0,0)}100%{box-shadow:0 0 0 0 rgba(0,0,0,0)}}
    @keyframes tkdemo-blink{50%{opacity:.3}}
    @media (prefers-reduced-motion: reduce){.tkdemo-target,#tkDemo .dm-btn.pulse,#tkDemo .dm-state.run i{animation:none}}
    @media (max-width:760px){
      #tkDemo{left:max(12px,env(safe-area-inset-left,0px));right:max(12px,env(safe-area-inset-right,0px));bottom:max(12px,env(safe-area-inset-bottom,0px));width:auto;max-width:none;max-height:62vh}
      #tkDemo.min{left:auto}
    }
  `;
  document.head.append(style);

  const st = () => DEMO.state;
  const clampStep = (i) => Math.max(0, Math.min(steps.length - 1, i));
  // 从说明页的“跳到这一步”进来：?demoStep=N
  const urlStep = Number(new URLSearchParams(location.search).get('demoStep'));
  if (urlStep >= 1) { st().tour.step = clampStep(urlStep - 1); prepare(steps[st().tour.step]); st().tour.open = true; DEMO.save(); }
  if (st().tour.min == null) st().tour.min = narrow();

  function stepDone(s) {
    if (s.doneWhen === 'login') return st().loggedIn && page !== 'login.html';
    if (s.actions.length) return s.actions.every((a) => DEMO.isDone(a));
    return (st().tour.seen || []).includes(s.n);
  }
  function prepare(s) {
    if (s?.needs && !DEMO.stageReached(s.needs)) DEMO.fastForward(s.needs, { through: true });
    if (s?.actions?.length) { const first = s.actions.find((a) => !DEMO.isDone(a)); if (first) DEMO.fastForward(first); }
  }
  function pageUrl(s) {
    const q = s.page === 'login.html' ? '' : `?project=${encodeURIComponent(pid)}${s.withSelection && sel ? `&selection=${encodeURIComponent(sel)}` : ''}`;
    return `${s.page}${q}${s.hash ? `#${s.hash}` : ''}`;
  }
  function go(i, { skip = false } = {}) {
    const cur = steps[st().tour.step];
    if (skip && cur && !stepDone(cur) && cur.actions.length) {
      DEMO.fastForward(cur.actions[cur.actions.length - 1], { through: true });
      DEMO.toast('已跳过：数据直接变成这一步做完后的样子。');
    }
    st().tour.step = clampStep(i);
    const s = steps[st().tour.step];
    prepare(s);
    st().tour.min = false;
    DEMO.save();
    const wantSel = s.withSelection && sel && new URLSearchParams(location.search).get('selection') !== sel;
    if (s.page !== page || wantSel) { location.href = pageUrl(s); return; }
    // 打样名单的标签页只在打开页面时按 # 选，所以换标签要重新加载
    if (s.hash && location.hash !== `#${s.hash}`) { location.hash = s.hash; location.reload(); return; }
    render();
    pointAt(true);
  }

  // ---- 指出要点的东西 ----
  function findTarget(t) {
    if (!t) return null;
    if (typeof t === 'string') return document.querySelector(t);
    const all = [...document.querySelectorAll(t.sel)].filter((el) => !el.closest('#tkDemo') && el.offsetParent !== null);
    return all.find((el) => el.textContent.trim().includes(t.text)) || null;
  }
  function currentTarget() {
    const s = steps[st().tour.step];
    if (!s || s.page !== page || !s.targets) return null;
    const next = s.actions.find((a) => !DEMO.isDone(a));
    return findTarget(next ? s.targets[next] || s.targets._ : stepDone(s) ? null : s.targets._);
  }
  let marked = null;
  function pointAt(scroll) {
    const el = currentTarget();
    if (marked && marked !== el) marked.classList.remove('tkdemo-target');
    marked = el;
    if (!el) return false;
    el.classList.add('tkdemo-target');
    if (scroll) el.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'center' });
    setTimeout(() => dodge(el), scroll ? 700 : 0);
    return true;
  }
  /** 要点的按钮被面板挡住时，面板挪到左下角（还挡着就收起来）。 */
  function dodge(el) {
    if (!el?.isConnected || narrow() || st().tour.min) { panel.classList.remove('left'); return; }
    const r = el.getBoundingClientRect();
    const p = panel.getBoundingClientRect();
    const hits = (left) => !(r.right < left || r.left > left + p.width || r.bottom < p.top || r.top > p.bottom);
    const rightLeft = window.innerWidth - 16 - p.width;
    if (!hits(rightLeft)) panel.classList.remove('left');
    else if (!hits(16)) panel.classList.add('left');
  }
  new MutationObserver(() => { if (!marked || !marked.isConnected) pointAt(false); }).observe(document.body, { childList: true, subtree: true });
  let dodgeQueued = false;
  window.addEventListener('scroll', () => { if (!marked || dodgeQueued) return; dodgeQueued = true; requestAnimationFrame(() => { dodgeQueued = false; dodge(marked); }); }, { passive: true });

  // ---- 面板 ----
  const panel = h('section#tkDemo', { 'aria-label': '演示向导' });
  document.body.append(panel);

  function terminalBlock() {
    const out = DEMO.data.extras?.trialOutput;
    const item = out?.items?.[0] || out?.item || out || {};
    const id = item.productId || item.product_id || item.id || '<商品ID>';
    const pick = {};
    for (const k of ['id', 'coverage', 'overview', 'dailyDays', 'reviewRows', 'reviews', 'issues']) if (item[k] !== undefined) pick[k] = item[k];
    if (pick.reviews && typeof pick.reviews === 'object') { const { rows, items, ...rest } = pick.reviews; pick.reviews = { ...rest, rows: `（${(rows || items || []).length} 条，略）` }; }
    if (pick.overview && typeof pick.overview === 'object' && Array.isArray(pick.overview.daily)) pick.overview = { ...pick.overview, daily: `（${pick.overview.daily.length} 天，略）` };
    const json = JSON.stringify(Object.keys(pick).length ? pick : item, null, 2);
    return [
      h('pre', `$ node scripts/echotik-probe.mjs --detail ${id} > detail-trial.json`),
      h('div.dm-sec', h('span', 'detail-trial.json 里要看的部分（演示数据）'), h('pre', json.length > 4000 ? `${json.slice(0, 4000)}\n…` : json)),
    ];
  }

  function render() {
    const s = steps[st().tour.step];
    const min = st().tour.min;
    panel.classList.toggle('min', min);
    const done = stepDone(s);
    const here = s.page === page;
    const replay = DEMO.replaying();
    const head = h('div.dm-head', { onclick: min ? () => { st().tour.min = false; DEMO.save(); render(); } : null },
      h('span.dm-badge', '演示'),
      h('b', min ? `向导 · 第 ${s.n}/${steps.length} 步` : `演示向导 · 第 ${s.n}/${steps.length} 步`),
      h('span.sp'),
      h('button.dm-x', { type: 'button', title: min ? '展开' : '收起', 'aria-label': min ? '展开向导' : '收起向导', onclick: (e) => { e.stopPropagation(); st().tour.min = !min; DEMO.save(); render(); } }, min ? '展开' : '收起'));
    if (min) { panel.replaceChildren(head); return; }

    const status = replay ? h('div.dm-state.run', h('i'), '正在回放录制的任务进度…（加速播放）')
      : done ? h('div.dm-state.ok', h('i'), s.actions.length ? '这一步做完了，可以点「下一步」。' : '看完了就点「下一步」。')
        : !here ? h('div.dm-state.go', h('i'), `这一步在「${pageName(s.page)}」页。`) : null;

    const body = h('div.dm-body',
      h('div', h('div.dm-phase', s.phase), h('h3', s.title)),
      status,
      s.actions.length > 1 ? h('ul.dm-acts', s.actions.map((a) => h(`li${DEMO.isDone(a) ? '.done' : a === s.actions.find((x) => !DEMO.isDone(x)) ? '.now' : ''}`, actionLabel(a)))) : null,
      h('div.dm-sec', h('span', '怎么做'), h('ol', s.do.map((t) => h('li', t)))),
      s.terminal ? terminalBlock() : null,
      h('div.dm-sec', h('span', '你会看到'), h('ul', s.see.map((t) => h('li', t)))),
      s.real ? h('div.dm-real', h('b', '真机上：'), s.real) : null);

    const nav = h('div.dm-nav',
      h('button.dm-btn', { type: 'button', disabled: s.n === 1, onclick: () => go(st().tour.step - 1) }, '上一步'),
      here ? h('button.dm-btn', { type: 'button', onclick: () => { if (!pointAt(true)) DEMO.toast(done ? '这一步已经做完了。' : '要点的东西还没出现，稍等页面加载，或往下翻一翻。'); } }, '指给我看')
        : h('button.dm-btn.pri', { type: 'button', onclick: () => go(st().tour.step) }, `去「${pageName(s.page)}」`),
      h('span.sp'),
      s.n < steps.length ? h(`button.dm-btn${done || !here ? '' : ''}${done ? '.pri.pulse' : ''}`, { type: 'button', onclick: () => { markSeen(s); go(st().tour.step + 1, { skip: true }); } }, done ? '下一步 →' : '跳过 →')
        : h('button.dm-btn.pri', { type: 'button', onclick: () => { markSeen(s); DEMO.toast('演示走完了。可以点「重置演示」从头再来。'); render(); } }, '完成'));

    const list = h('div.dm-list', steps.map((x, i) => h(`button${i === st().tour.step ? '.on' : ''}${stepDone(x) ? '.done' : ''}`, { type: 'button', onclick: () => go(i) }, h('em', stepDone(x) ? '✓' : String(x.n)), h('span', `${x.title}`))));

    const home = (() => { try { return localStorage.getItem('tkdemo:home'); } catch { return null; } })();
    const sim = h('div.dm-sim',
      h('span', '模拟异常'),
      h('label', h('input', { type: 'checkbox', checked: st().sim.offline || null, onchange: (e) => DEMO.setSim('offline', e.target.checked) }), '连不上主机'),
      h('label', h('input', { type: 'checkbox', checked: st().sim.egoDown || null, onchange: (e) => DEMO.setSim('egoDown', e.target.checked) }), 'Ego Lite 没响应'));
    const more = h('details', { open: st().tour.listOpen || null, ontoggle: (e) => { st().tour.listOpen = e.target.open; DEMO.save(); } },
      h('summary', '全部步骤 · 模拟异常 · 重置'),
      list,
      h('div.dm-more', sim,
        h('div.dm-nav',
          h('button.dm-btn', { type: 'button', onclick: () => { DEMO.reset(); st().tour.step = 0; DEMO.save(); location.href = pageUrl(steps[0]); } }, '重置演示'),
          h('span.sp'),
          home ? h('a', { href: home, style: { color: 'var(--link)', textDecoration: 'none', fontSize: '12px' } }, '演示说明') : null)));
    const foot = h('div.dm-foot', nav, more);

    panel.replaceChildren(head, body, foot);
    pointAt(false);
  }
  function markSeen(s) { const seen = st().tour.seen || []; if (!seen.includes(s.n)) seen.push(s.n); st().tour.seen = seen; DEMO.save(); }
  const PAGE_NAMES = { 'home.html': '流程看板', 'login.html': '登录', 'brands.html': '1 品牌语言', 'products.html': '2 榜单', 'grid.html': '3 格子', 'funnel.html': '4 漏斗', 'selections.html': '5·6·8 打样名单', 'studio.html': '7 溶图', 'jobs.html': '任务', 'host.html': '主机', 'account.html': '账号' };
  function pageName(p) { return PAGE_NAMES[p] || p; }
  function actionLabel(id) { return DEMO.data.actions.find((a) => a.id === id)?.label || id; }

  // 操作做完、回放结束时刷新面板
  let lastDone = st().done.length;
  DEMO.subscribe(() => {
    if (st().done.length > lastDone) {
      // 没跟着向导、自己点到了后面的操作：向导跟到那一步
      const latest = st().done[st().done.length - 1];
      const owner = steps.findIndex((x) => x.actions.includes(latest));
      if (owner > st().tour.step) { st().tour.step = owner; DEMO.save(); }
    }
    render();
    if (st().done.length > lastDone) {
      lastDone = st().done.length;
      const s = steps[st().tour.step];
      if (stepDone(s) && s.page === page) DEMO.toast(s.n < steps.length ? `第 ${s.n} 步完成。点向导里的「下一步」继续。` : '演示走完了。');
    }
  });
  // 切换“模拟异常”后让顶栏马上重新检查（连续失败两次才出红条，所以查两次）
  let lastSim = JSON.stringify(st().sim);
  DEMO.subscribe(() => {
    const now = JSON.stringify(st().sim);
    if (now === lastSim) return;
    lastSim = now;
    const ping = () => document.dispatchEvent(new Event('visibilitychange'));
    ping(); setTimeout(ping, 400);
  });
  // 这一步做完了、下一步就在这个页面：直接翻到下一步
  // （跳着逛的时候：这一步做完了，就跳到这个页面上后面第一个还没做的步骤）
  if (!urlStep && stepDone(steps[st().tour.step])) {
    // 只在中间的步骤都做完时才跳，免得把没做的步骤（比如主机页）跳过去
    let j = st().tour.step + 1;
    while (j < steps.length && stepDone(steps[j]) && steps[j].page !== page) j += 1;
    if (j < steps.length && steps[j].page === page && !stepDone(steps[j])) { st().tour.step = j; prepare(steps[j]); DEMO.save(); }
  }
  // 登录页登录后、或在这一步的页面上停留，就算“看过”
  if (steps[st().tour.step]?.page === page && !steps[st().tour.step].actions.length) setTimeout(() => { markSeen(steps[st().tour.step]); render(); }, 4000);
  render();
  setTimeout(() => pointAt(false), 1200);
})();
