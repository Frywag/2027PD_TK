/* 顶栏：导航（按 8 个步骤）、主机状态、Ego Lite、任务、异常、当前账号；连不上主机时红条提示。
   思路来自 1688-inquiry-agent 的 public/shell.js。 */
(() => {
  const { h, api } = window.TK;
  const NAV = [
    { href: '/', label: '流程看板', match: (p) => p === '/' || p === '/index.html' },
    { href: '/brands.html', label: '1 品牌语言' },
    { href: '/products.html', label: '2 榜单' },
    { href: '/grid.html', label: '3 格子' },
    { href: '/funnel.html', label: '4 漏斗' },
    { href: '/selections.html', label: '5·6·8 打样名单' },
    { href: '/studio.html', label: '7 溶图' },
    { href: '/jobs.html', label: '任务' },
    { href: '/host.html', label: '主机' },
  ];
  const path = location.pathname;
  const style = document.createElement('style');
  style.textContent = `
    body{padding-top:46px}
    #shellBar{position:fixed;inset:0 0 auto 0;height:46px;z-index:1000;display:flex;align-items:center;gap:14px;padding:0 14px;background:#17211c;color:#e9f0ec;font-size:13px;box-shadow:0 1px 0 rgba(255,255,255,.08);overflow-x:auto}
    #shellBar .name{font-weight:700;white-space:nowrap}
    #shellBar nav{display:flex;height:100%}
    #shellBar nav a{display:flex;align-items:center;padding:0 10px;color:#b9c7bf;text-decoration:none;border-bottom:2px solid transparent;white-space:nowrap}
    #shellBar nav a:hover{color:#fff}
    #shellBar nav a.on{color:#fff;border-bottom-color:#5fbf93}
    #shellBar .status{margin-left:auto;display:flex;align-items:center;gap:12px;white-space:nowrap}
    #shellBar .pill{display:inline-flex;align-items:center;gap:6px;color:#b9c7bf;text-decoration:none}
    #shellBar .pill i{width:8px;height:8px;border-radius:50%;background:#7b8a82}
    #shellBar .pill.ok i{background:#5fbf93}
    #shellBar .pill.warn i{background:#e0a23b}
    #shellBar .pill.bad i{background:#e0685c}
    #shellBar .pill.bad,#shellBar .pill.warn{color:#fff}
    #shellBar button{font-size:12px;padding:4px 8px;border:1px solid rgba(255,255,255,.3);border-radius:4px;background:transparent;color:#fff;cursor:pointer}
    #shellBar .user{color:#e9f0ec;text-decoration:none;padding:3px 8px;border:1px solid rgba(255,255,255,.22);border-radius:4px}
    #shellBar [hidden]{display:none !important}
    #shellOffline{position:fixed;inset:46px 0 auto 0;z-index:999;padding:8px 16px;background:#a53f36;color:#fff;display:none}
    #shellOffline.show{display:block}
  `;
  document.head.append(style);
  const pill = (id, text) => h(`span.pill#${id}`, h('i'), h('span', text));
  const bar = h('div#shellBar',
    h('span.name', '后手跟款工作台'),
    h('nav', NAV.map((n) => h('a', { href: n.href, class: (n.match ? n.match(path) : path === n.href) ? 'on' : '' }, n.label))),
    h('div.status',
      pill('shHost', '连接主机'), pill('shEgo', 'Ego Lite'),
      h('button#shWake', { hidden: true }, '唤起 Ego Lite'),
      h('a.pill#shJobs', { href: '/jobs.html' }, h('i'), h('span', '任务')),
      h('a.pill.warn#shDiag', { href: '/host.html#anomalies', hidden: true }, h('i'), h('span', '异常')),
      h('a.user#shUser', { href: '/account.html', hidden: true })));
  const offline = h('div#shellOffline', { role: 'alert' });
  document.body.prepend(offline);
  document.body.prepend(bar);
  const set = (id, tone, text) => { const el = document.getElementById(id); el.className = `pill ${tone}`; el.querySelector('span').textContent = text; };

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
