// 录制数据里的请求键。浏览器端的演示运行时（demo/runtime/mock.js）用同样的规则查表，两边要一致：
//   `${METHOD} ${pathname}`，有查询参数时再加 `?` + 按参数名排序（同名参数保持原顺序）、
//   名和值都用 encodeURIComponent 编码、用 & 连接。空值也保留（例如 `q=`）。
//   例：normKey('GET', '/api/projects/p_1/products?q=&included=1&offset=0&limit=100')
//     → 'GET /api/projects/p_1/products?included=1&limit=100&offset=0&q='
// 例外：任务详情 /api/jobs/:id 只按路径录（不带 ?after=），运行时自己按 after 截日志。

export function normKey(method, url) {
  const u = new URL(String(url), 'http://demo.local');
  const pairs = [...u.searchParams.entries()]
    .map((pair, i) => [...pair, i])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[2] - b[2]));
  const q = pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
  return `${String(method || 'GET').toUpperCase()} ${u.pathname}${q ? `?${q}` : ''}`;
}

/** 键 → { method, path, params }（normKey 的反向）。 */
export function splitKey(key) {
  const i = key.indexOf(' ');
  const method = key.slice(0, i);
  const rest = key.slice(i + 1);
  const q = rest.indexOf('?');
  return { method, path: q < 0 ? rest : rest.slice(0, q), params: new URLSearchParams(q < 0 ? '' : rest.slice(q + 1)) };
}

/** 录制用：任务详情去掉 after，其余照常。 */
export function recordKey(method, url) {
  const key = normKey(method, url);
  const { path } = splitKey(key);
  if (/^\/api\/jobs\/[^/]+$/.test(path)) return `${String(method || 'GET').toUpperCase()} ${path}`;
  return key;
}
