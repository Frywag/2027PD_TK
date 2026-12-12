// 网站热度：Tranco 全球网站排名（tranco-list.eu，免费、公开，综合 Cloudflare Radar、Chrome 用户体验报告等几家流量榜，每天更新）。
// 只是“全站流量”的代理指标：不分国家、不分人群，越小越火。查不到（太小众、网络不通）返回 null，不影响找品牌。
// 只发品牌官网的域名，不带任何用户信息。
export function createSiteRank({ fetchImpl = fetch, paceMs = 1100, timeoutMs = 15_000 } = {}) {
  let last = 0;
  let queue = Promise.resolve();
  const cache = new Map();
  // 几个候选同时核：排队一个一个查，间隔 paceMs（Tranco 免费接口有频率限制）
  const paced = () => { const turn = queue.then(async () => { const wait = last + paceMs - Date.now(); if (wait > 0) await new Promise((r) => setTimeout(r, wait)); last = Date.now(); }); queue = turn.catch(() => {}); return turn; };
  return {
    /** → { rank, rank30, date } 或 null。rank30 = 大约 30 天前的排名（看趋势）。 */
    async rank(domain, { signal } = {}) {
      const key = String(domain || '').toLowerCase().replace(/^www\./, '');
      if (!key) return null;
      if (cache.has(key)) return cache.get(key);
      await paced();
      let out = null;
      try {
        const res = await fetchImpl(`https://tranco-list.eu/api/ranks/domain/${encodeURIComponent(key)}`, { headers: { accept: 'application/json' }, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs) });
        if (res.status === 429) { await new Promise((r) => setTimeout(r, 3000)); last = Date.now(); }
        if (res.ok) {
          const ranks = (await res.json())?.ranks || [];
          if (ranks.length) out = { rank: ranks[0].rank, rank30: ranks[Math.min(29, ranks.length - 1)].rank, date: ranks[0].date };
        }
      } catch (error) {
        if (signal?.aborted) throw error;
        out = null;
      }
      cache.set(key, out);
      return out;
    },
  };
}
