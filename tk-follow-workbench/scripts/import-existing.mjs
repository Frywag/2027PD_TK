#!/usr/bin/env node
// 把仓库里已有的阶段成果导进工作台（服务要先启动；在主机本机跑，本机调接口不用登录）：
//   npm run import:existing
//   node scripts/import-existing.mjs --port 4320 --project "连衣裙·BuddyLove 复盘"
// 会做：导入 24 个种子品牌 → 导入 P5 采集的品牌商品（6859 行）→ 用 BuddyLove匹配结果.csv 复原 Buddy Love 的设计语言画像
// → 新建一个复盘项目 → 导入 1197 款（带视觉标签）+ EchoTik 142 款的 2–5 月月销和差评 → 自动推进：筛选 → 归格 → 漏斗。
// 需要仓库的 Git LFS 文件已经拉下来（git lfs pull）。
const args = process.argv.slice(2);
const get = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; };
const base = `http://127.0.0.1:${get('--port', process.env.PORT || '4320')}`;
const projectName = get('--project', '连衣裙·BuddyLove 复盘（导入已有成果）');

async function api(path, body, method = body ? 'POST' : 'GET') {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${path}：${data.error || res.status}`);
  return data;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function settle(projectId = '') {
  for (let i = 0; i < 600; i++) {
    const { jobs } = await api(`/api/jobs?projectId=${projectId}&status=queued,running`);
    if (!jobs.length) return;
    await wait(500);
  }
}

try {
  await api('/api/health');
} catch {
  console.error(`连不上 ${base}，先启动服务（npm start 或安装脚本）`);
  process.exit(1);
}
const step = (t) => console.log(`→ ${t}`);
step('导入种子品牌');
console.log('  ', await api('/api/brands/seed', {}));
step('导入 P5 品牌商品（后台任务）');
await api('/api/brands/import', { repoFile: 'p5' }).catch((e) => console.log('  跳过：', e.message));
await settle();
const { brands } = await api('/api/brands');
const bl = brands.find((b) => b.name === 'Buddy Love');
step('用 BuddyLove匹配结果.csv 复原 Buddy Love 设计语言');
await api(`/api/brands/${bl.id}/language/import`, { repoFile: 'buddylove' });
step(`新建项目「${projectName}」`);
const { project } = await api('/api/projects', { name: projectName, category: '连衣裙', brandIds: [bl.id], notes: '用仓库里 BuddyLove 1197 款的已有结果复盘，验证漏斗规则', params: { filter: { window: 90, topN: 1000, minSales: 1, minSales30d: 1 } } });
step('导入 1197 款（含视觉标签），自动推进 筛选 → 打标 → 归格 → 漏斗');
console.log('  ', await fetch(`${base}/api/projects/${project.id}/products/import`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ repoFile: 'buddylove', chain: '1' }) }).then((r) => r.json()));
await settle(project.id);
step('补 142 款 2–5 月月销和差评，再跑一次漏斗');
console.log('  ', await fetch(`${base}/api/projects/${project.id}/products/import`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ repoFile: 'echotik142', autoFilter: '0' }) }).then((r) => r.json()));
await api('/api/jobs', { type: 'funnel.run', projectId: project.id });
await settle(project.id);
const f = await api(`/api/projects/${project.id}/funnel?brandId=${bl.id}&limit=1`);
console.log('✓ 完成。漏斗去向：', f.summary.destinations);
console.log(`  打开 ${base}/?project=${project.id}`);
