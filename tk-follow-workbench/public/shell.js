/* 顶栏：导航（按 8 个步骤）、主机状态、Ego Lite、任务、异常、当前账号；连不上主机时红条提示。
   思路来自 1688-inquiry-agent 的 public/shell.js。 */
(() => {
  const { h, api } = window.TK;
  const NAV = [
    { href: '/', label: '流程看板', match: (p) => p === '/' || p === '/index.html' },
    { href: '/brands.html', label: '1 品牌语言' },
    { href: '/products.html', label: '2 榜单' },
    { href: '/grid.html', label: '3 格子' },
    { href: '/funnel.html', label: '4 候选' },
    { href: '/selections.html', label: '5·6·8 打样名单' },
    { href: '/studio.html', label: '7 溶图' },
    { href: '/taxonomies.html', label: '标签库' },
    { href: '/jobs.html', label: '任务' },
    { href: '/host.html', label: '主机' },
  ];
  const path = location.pathname;
  const style = document.createElement('style');
  style.textContent = `
    :root{--shell-h:52px}
    #shellBar{position:sticky;top:0;z-index:1000;height:var(--shell-h);background:var(--nav-bg,rgba(251,251,253,.72));-webkit-backdrop-filter:saturate(180%) blur(20px);backdrop-filter:saturate(180%) blur(20px);border-bottom:1px solid var(--hairline,rgba(0,0,0,.08));color:var(--text,#1d1d1f);font-size:13px;letter-spacing:-.01em}
    @supports not ((backdrop-filter:blur(1px)) or (-webkit-backdrop-filter:blur(1px))){#shellBar{background:var(--nav-solid,#fbfbfd)}}
    #shellBar .sh-in{height:100%;max-width:calc(var(--page-max,1240px) + var(--gutter,24px) * 2);margin:0 auto;padding:0 var(--gutter,24px);display:grid;grid-template-columns:auto minmax(0,1fr) auto;align-items:center;gap:20px}
    #shellBar .name{display:inline-flex;align-items:center;gap:8px;font-size:15px;font-weight:600;letter-spacing:-.02em;color:var(--text,#1d1d1f);text-decoration:none;white-space:nowrap}
    #shellBar .name img{width:20px;height:20px;border-radius:5px;display:block}
    #shellBar nav{display:flex;align-items:stretch;height:100%;min-width:0;overflow-x:auto;scrollbar-width:none;overscroll-behavior-x:contain}
    #shellBar nav::-webkit-scrollbar{display:none}
    #shellBar nav a{position:relative;display:flex;align-items:center;flex:none;padding:0 10px;color:var(--text-2,#6e6e73);text-decoration:none;white-space:nowrap;transition:color .2s ease}
    #shellBar nav a:hover{color:var(--text,#1d1d1f)}
    #shellBar nav a.on{color:var(--text,#1d1d1f);font-weight:500}
    #shellBar nav a.on::after{content:"";position:absolute;left:50%;bottom:0;width:18px;height:2px;border-radius:2px;background:var(--accent,#0071e3);transform:translateX(-50%)}
    #shellBar nav a:focus-visible,#shellBar .name:focus-visible{outline:2px solid var(--accent,#0071e3);outline-offset:-4px;border-radius:8px}
    #shellBar .status{display:flex;align-items:center;gap:6px;white-space:nowrap;min-width:0}
    #shellBar .pill{display:inline-flex;align-items:center;gap:6px;height:26px;padding:0 10px;border-radius:980px;background:var(--fill,rgba(0,0,0,.05));color:color-mix(in srgb,var(--text-2,#6e6e73) 70%,var(--text,#1d1d1f));font-size:12px;font-weight:500;letter-spacing:0;text-decoration:none;transition:background-color .2s ease,color .2s ease}
    #shellBar a.pill:hover{background:var(--fill-hover,rgba(0,0,0,.08));color:var(--text,#1d1d1f)}
    #shellBar .pill i{width:6px;height:6px;border-radius:50%;background:var(--text-3,#86868b);flex:none}
    #shellBar .pill.ok i{background:var(--green-solid,#34c759)}
    #shellBar .pill.warn i{background:var(--orange-solid,#ff9f0a)}
    #shellBar .pill.bad i{background:var(--red-solid,#ff3b30)}
    #shellBar .pill.warn{background:var(--orange-fill);color:var(--orange-text)}
    #shellBar .pill.bad{background:var(--red-fill);color:var(--red-text)}
    #shellBar .pill.bad i{animation:tk-pulse 1.4s ease-in-out infinite}
    #shellBar button{height:26px;padding:0 12px;border:0;border-radius:980px;background:var(--accent-fill,#0071e3);color:#fff;font-size:12px;font-weight:500;cursor:pointer;transition:background-color .2s ease}
    #shellBar button:hover{background:var(--accent-fill-hover,#0077ed)}
    #shellBar button:disabled{opacity:.4;cursor:default}
    #shellBar .user{display:inline-flex;align-items:center;height:26px;padding:0 12px;margin-left:4px;border-radius:980px;color:var(--link,#0066cc);font-size:12px;font-weight:500;text-decoration:none;box-shadow:inset 0 0 0 1px var(--separator,#d2d2d7);transition:background-color .2s ease}
    #shellBar .user:hover{background:var(--accent-tint,rgba(0,113,227,.09))}
    #shellBar :is(.pill,.user,button):focus-visible{outline:none;box-shadow:0 0 0 1.5px var(--accent,#0071e3),0 0 0 4.5px var(--ring,rgba(0,113,227,.3))}
    #shellBar [hidden]{display:none !important}
    #shellOffline{position:sticky;top:var(--shell-h);z-index:999;display:none;align-items:center;gap:10px;padding:10px max(var(--gutter,24px),calc((100% - var(--page-max,1240px)) / 2));background:var(--red-fill,rgba(255,59,48,.12));color:var(--red-text,#d70015);font-size:13px;font-weight:500;line-height:1.45;-webkit-backdrop-filter:saturate(180%) blur(20px);backdrop-filter:saturate(180%) blur(20px);border-bottom:1px solid var(--hairline,rgba(0,0,0,.08))}
    #shellOffline::before{content:"";width:8px;height:8px;border-radius:50%;background:var(--red-solid,#ff3b30);flex:none}
    #shellOffline.show{display:flex}
    @media (max-width:1180px){
      #shellBar .sh-in{gap:12px}
      #shellBar nav{-webkit-mask-image:linear-gradient(90deg,transparent,#000 12px,#000 calc(100% - 20px),transparent);mask-image:linear-gradient(90deg,transparent,#000 12px,#000 calc(100% - 20px),transparent)}
      #shellBar .pill:not(.bad):not(.warn){padding:0 8px}
      #shellBar .pill:not(.bad):not(.warn) span{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
    }
    @media (max-width:760px){
      :root{--shell-h:88px}
      #shellBar .sh-in{grid-template-columns:auto minmax(0,1fr);grid-template-rows:46px 42px;column-gap:8px;row-gap:0;padding:0}
      #shellBar .name{grid-area:1/1;padding-left:16px}
      #shellBar .status{grid-area:1/2;justify-content:flex-end;overflow-x:auto;scrollbar-width:none;padding-right:16px}
      #shellBar .status::-webkit-scrollbar{display:none}
      #shellBar nav{grid-area:2/1/3/3;padding:0 6px;border-top:1px solid var(--hairline,rgba(0,0,0,.08))}
      #shellBar nav a{padding:0 10px}
    }
  `;
  document.head.append(style);
  const pill = (id, text) => h(`span.pill#${id}`, { title: text }, h('i'), h('span', text));
  const isOn = (n) => (n.match ? n.match(path) : path === n.href);
  const nav = h('nav', { 'aria-label': '页面' }, NAV.map((n) => h('a', { href: n.href, class: isOn(n) ? 'on' : '', 'aria-current': isOn(n) ? 'page' : null }, n.label)));
  const bar = h('div#shellBar',
    h('div.sh-in',
      h('a.name', { href: '/', title: '流程看板' }, h('img', { src: '/favicon.svg', alt: '' }), h('span', '后手跟款工作台')),
      nav,
      h('div.status',
        pill('shHost', '连接主机'), pill('shEgo', 'Ego Lite'),
        h('button#shWake', { hidden: true }, '唤起 Ego Lite'),
        h('a.pill#shJobs', { href: '/jobs.html', title: '任务' }, h('i'), h('span', '任务')),
        h('a.pill.warn#shDiag', { href: '/host.html#anomalies', hidden: true }, h('i'), h('span', '异常')),
        h('a.user#shUser', { href: '/account.html', hidden: true }))));
  const offline = h('div#shellOffline', { role: 'alert' });
  document.body.prepend(offline);
  document.body.prepend(bar);
  // 窄屏时把当前页的链接滚到导航条中间
  requestAnimationFrame(() => { const on = nav.querySelector('a.on'); if (on && nav.scrollWidth > nav.clientWidth) nav.scrollLeft = on.offsetLeft - (nav.clientWidth - on.offsetWidth) / 2; });
  const set = (id, tone, text) => { const el = document.getElementById(id); el.className = `pill ${tone}`; el.title = text; el.querySelector('span').textContent = text; };

  let failures = 0;
  let wasOffline = false;
  async function check() {
    try {
      const r = await fetch('/api/health', { cache: 'no-store', signal: AbortSignal.timeout(5000) });
      if (r.status === 401) { location.href = `/login.html?next=${encodeURIComponent(location.pathname + location.search)}`; return; }
      const s = await r.json();
      failures = 0;
      offline.classList.remove('show');
      set('shHost', 'ok', `主机 ${s.hostname || ''} 在线`);
      if (s.egoOk === true) set('shEgo', 'ok', 'Ego Lite 正常');
      else if (s.egoOk === false) set('shEgo', 'bad', 'Ego Lite 没有响应');
      else set('shEgo', '', 'Ego Lite 未检查');
      document.getElementById('shWake').hidden = s.egoOk !== false;
      set('shJobs', s.blocked ? 'bad' : s.jobsRunning ? 'ok' : '', s.blocked ? `${s.blocked} 个任务待处理` : s.jobsRunning ? `${s.jobsRunning} 个任务运行中` : '任务空闲');
      const diag = document.getElementById('shDiag');
      diag.hidden = !s.anomalies;
      if (s.anomalies) set('shDiag', 'warn', `${s.anomalies} 项异常`);
      if (wasOffline) { wasOffline = false; window.dispatchEvent(new CustomEvent('shell:reconnected')); }
    } catch {
      failures += 1;
      if (failures >= 2) {
        wasOffline = true;
        set('shHost', 'bad', '连不上主机');
        offline.textContent = '连不上 Mac 主机，页面上的内容可能不是最新的。正在自动重连；请确认那台 Mac 开着、和这台电脑在同一个网络。';
        offline.classList.add('show');
      }
    }
  }
  document.getElementById('shWake').addEventListener('click', async (e) => {
    e.target.disabled = true; e.target.textContent = '正在唤起…';
    try { await api('/api/host/ego/launch', { method: 'POST' }); } catch (error) { window.TK.fail(error); }
    e.target.disabled = false; e.target.textContent = '唤起 Ego Lite'; check();
  });
  api('/api/auth/status').then((s) => {
    const link = document.getElementById('shUser');
    if (s.user) { link.textContent = s.user.displayName || s.user.username; link.hidden = false; window.TK.user = s.user; }
    else if (!s.accountsEnabled) { link.textContent = '注册第一个账号'; link.href = '/login.html'; link.hidden = false; }
  }).catch(() => {});
  // 页面报错记到主机日志
  let reports = 0;
  const report = (payload) => { if (reports++ >= 20) return; fetch('/api/diag/client', { method: 'POST', keepalive: true, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ page: location.pathname, ...payload }) }).catch(() => {}); };
  window.addEventListener('error', (e) => { if (e.message) report({ type: 'error', message: e.message, source: `${e.filename}:${e.lineno}` }); });
  window.addEventListener('unhandledrejection', (e) => { const m = String(e.reason?.message || e.reason || ''); if (!/Failed to fetch|需要登录/.test(m)) report({ type: 'rejection', message: m }); });
  check();
  setInterval(check, 8000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) check(); });
})();
