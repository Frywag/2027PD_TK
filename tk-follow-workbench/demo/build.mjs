#!/usr/bin/env node
/* 生成演示版：把 public/ 的真实页面拷到 demo/dist/，路径改成相对路径，注入演示运行时和录制数据。
   用法：node demo/record/record.mjs   （先录数据，生成 demo/data/fixtures.json）
         node demo/build.mjs            （再打包，输出 demo/dist/）
   demo/dist/tk-demo.html 是发布成 Artifact 时的入口（说明页片段）；本地双击用 demo/dist/打开演示.html。其他文件和它放在同一个文件夹。 */
import { readFileSync, writeFileSync, mkdirSync, rmSync, readdirSync, copyFileSync, cpSync, existsSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';

const DEMO = dirname(fileURLToPath(import.meta.url));
const APP = join(DEMO, '..');
const PUB = join(APP, 'public');
const OUT = process.env.DEMO_OUT || join(DEMO, 'dist');
const ENTRY = 'tk-demo.html';

const fixtures = process.env.DEMO_FIXTURES || join(DEMO, 'data', 'fixtures.json');
if (!existsSync(fixtures)) { console.error('缺 demo/data/fixtures.json：先运行 node demo/record/record.mjs'); process.exit(1); }

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

const rename = (f) => (f === 'index.html' ? 'home.html' : f);
const problems = [];

/** 站内绝对路径 → 相对路径（演示版放在任意子路径下也能用）。/api/ 和 /files/ 留给运行时拦截。 */
function relativize(text, file) {
  let t = text;
  t = t.replace(/(["'`(])\/index\.html/g, '$1home.html');
  t = t.replace(/(["'`(])\/([a-z]+\.html)/g, '$1$2');
  t = t.replace(/(["'`(])\/(app\.css|common\.js|shell\.js|favicon\.svg)/g, '$1$2');
  t = t.replace(/href: '\/'/g, "href: 'home.html'");
  t = t.replace(/href="\/"/g, 'href="home.html"');
  t = t.replace(/`\/\?project=/g, '`home.html?project=');
  // 剩下的站内绝对路径（不含 /api/、/files/）列出来，人工看一眼
  for (const m of t.matchAll(/["'`]\/(?!api\/|files\/|\/)[^"'`\s<>]*/g)) {
    const s = m[0];
    if (/^["'`]\/["'`]?$/.test(s)) continue;
    problems.push(`${file}: ${s.slice(0, 60)}`);
  }
  return t;
}
function mustReplace(text, file, from, to) {
  if (!text.includes(from)) throw new Error(`${file} 里找不到要替换的内容：${from}（页面改过了？更新 demo/build.mjs）`);
  return text.split(from).join(to);
}

// ---- 页面 ----
const pages = readdirSync(PUB).filter((f) => f.endsWith('.html'));
for (const f of pages) {
  let t = relativize(readFileSync(join(PUB, f), 'utf8'), f);
  t = mustReplace(t, f, '<script src="common.js"></script>', '<script src="demo-data.js"></script><script src="demo-mock.js"></script><script src="common.js"></script><script src="demo-tour.js"></script><script src="demo-guide.js" defer></script>');
  t = t.replace(/<title>([^<]*)<\/title>/, '<title>$1 · 演示</title>');
  if (f === 'login.html') {
    // next 可能是 /account.html 这种站内绝对路径：改成相对路径；别的站点的地址不跳
    t = mustReplace(t, f, "get('next') || '/'", "get('next')?.replace(/^\\/(?=[a-z]+\\.html)/, '').replace(/^(\\/\\/|[^/?#]*:).*/, 'home.html') || 'home.html'");
    t = mustReplace(t, f, "location.href = next.startsWith('/') ? next : '/';", "location.href = next;");
  }
  writeFileSync(join(OUT, rename(f)), t);
}

// ---- 公共脚本、样式 ----
let shell = relativize(readFileSync(join(PUB, 'shell.js'), 'utf8'), 'shell.js');
shell = mustReplace(shell, 'shell.js', 'const path = location.pathname;', "const path = location.pathname.split('/').pop() || 'home.html';");
writeFileSync(join(OUT, 'shell.js'), shell);
writeFileSync(join(OUT, 'common.js'), relativize(readFileSync(join(PUB, 'common.js'), 'utf8'), 'common.js'));
copyFileSync(join(PUB, 'app.css'), join(OUT, 'app.css'));
copyFileSync(join(PUB, 'favicon.svg'), join(OUT, 'favicon.svg'));
// 立体视图：viz3d.js 用相对路径引 vendor/ 里的 Three.js，整个目录照搬
copyFileSync(join(PUB, 'viz3d.js'), join(OUT, 'viz3d.js'));
cpSync(join(PUB, 'vendor'), join(OUT, 'vendor'), { recursive: true });

// ---- 演示运行时 ----
copyFileSync(join(DEMO, 'runtime', 'mock.js'), join(OUT, 'demo-mock.js'));
copyFileSync(join(DEMO, 'runtime', 'guide.js'), join(OUT, 'demo-guide.js'));
copyFileSync(join(DEMO, 'runtime', 'tour.js'), join(OUT, 'demo-tour.js'));
const data = JSON.parse(readFileSync(fixtures, 'utf8'));
writeFileSync(join(OUT, 'demo-data.js'), `/* 录制数据：node demo/record/record.mjs 生成，不要手改 */\nwindow.TKDEMO_DATA = ${JSON.stringify(data)};\n`);

// ---- 入口说明页（不带 <html>/<head>/<body>：发布成 Artifact 时会自动包一层） ----
let commit = '';
try { commit = execSync('git rev-parse --short HEAD', { cwd: APP }).toString().trim(); } catch { /* 不是 git 仓库 */ }
const built = new Date(data.generatedAt || Date.now());
const pad = (n) => String(n).padStart(2, '0');
const stamp = `${built.getFullYear()}-${pad(built.getMonth() + 1)}-${pad(built.getDate())}`;
let launcher = readFileSync(join(DEMO, 'launcher.html'), 'utf8');
launcher = launcher.replace('{{BUILD}}', `数据录制于 ${stamp}${commit ? ` · 代码版本 ${commit}` : ''}`).replace('{{PROJECT_ID}}', String(data.project?.id || ''))
  .replace('{{SELECTION_ID}}', String(data.actions.map((x) => x.match?.bodyHint?.selectionId).find(Boolean) || ''));
writeFileSync(join(OUT, ENTRY), launcher);
// 本地双击打开用的完整页面（发 zip 给别人时用这个当入口；发布成 Artifact 时用上面那个片段）
writeFileSync(join(OUT, '打开演示.html'), `<!doctype html>\n<html lang="zh-CN">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">\n</head>\n<body>\n${launcher}\n</body>\n</html>\n`);

// ---- 汇总 ----
const files = readdirSync(OUT);
const size = files.reduce((n, f) => n + statSync(join(OUT, f)).size, 0);
console.log(`✓ demo/dist：${files.length} 个文件，共 ${(size / 1024 / 1024).toFixed(2)} MB；入口 ${ENTRY}`);
if (problems.length) { console.log('\n这些站内绝对路径没有改写，确认一下是否需要：'); for (const p of [...new Set(problems)]) console.log(`  ${p}`); }
