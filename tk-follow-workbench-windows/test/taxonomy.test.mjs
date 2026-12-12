// 品类标签库：格式检查、关键词写法、读写（内置 + 页面上加的）、按项目选库、接口。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  validateTaxonomy, compileTaxonomy, compileKeyword, extractFromText, createTaxonomyRegistry, templateTaxonomy, defaultTaxonomy, BUILTIN_DIR, TaxonomyError,
} from '../src/domain/taxonomy.mjs';
import { tagFromText, planFields, mergeTags, parseVisionTags, visionSystemPrompt, visionSchema, visionUserText } from '../src/domain/tagging.mjs';
import { computeLanguage, scoreProduct, scoreKeys } from '../src/domain/matching.mjs';
import { evaluateProduct, funnelCoreOf } from '../src/domain/funnel.mjs';
import { loadConfig } from '../src/config.mjs';
import { createApp } from '../src/app.mjs';

/** 一个最小的“上衣”库，用来测通用性。 */
function topsLibrary(overrides = {}) {
  return {
    format: 'tk-taxonomy/1', id: 'tops', name: '女士上衣', version: '1', aliases: ['上衣', 'tops'], detect: ['blouse', 'top', 'tee', 'shirt'],
    axes: [
      { id: 'top_type', key: 'tt', label: '款式', ask: 'both', core: true, values: [{ name: '衬衫', keywords: ['blouse', 'shirt'] }, { name: 'T恤', keywords: ['tee', 't shirt'] }, { name: '吊带', keywords: ['cami', 'tank'] }] },
      { id: 'color_family', key: 'c', label: '主色', ask: 'both', core: true, multi_hit: 'ask', title_only: true, values: [{ name: '黑', keywords: ['black'] }, { name: '白', keywords: ['white'] }] },
      { id: 'pattern', key: 'p', label: '图案', ask: 'both', core: true, broad: [{ keywords: ['floral'], values: ['大花', '小花'] }], values: [{ name: '纯色', keywords: ['solid'] }, { name: '大花' }, { name: '小花', keywords: ['ditsy'] }] },
      { id: 'fabric', key: 'f', label: '材质', ask: 'text', values: [{ name: '棉', keywords: ['cotton'] }, { name: '雪纺', keywords: ['chiffon', '雪纺'] }] },
      { id: 'line', key: 'ln', label: '线条', group: 'rulers', ask: 'vision', values: ['柔', '直'] },
    ],
    decorations: { key: 'd', values: [{ name: 'bow', label: '蝴蝶结', keywords: ['bow'] }] },
    negative_words: ['pajama'],
    ...overrides,
  };
}

test('格式检查：常见写错的地方都能说清楚', () => {
  assert.deepEqual(validateTaxonomy(topsLibrary()).errors, []);
  assert.deepEqual(validateTaxonomy(templateTaxonomy()).errors, [], '空模板本身是合法的');
  assert.deepEqual(validateTaxonomy(JSON.parse(readFileSync(join(BUILTIN_DIR, 'dress.json'), 'utf8'))).errors, []);
  const bad = topsLibrary({ id: 'Tops!', axes: [
    { id: 'a', key: 'd', label: 'A', values: ['x'] },
    { id: 'a', key: 'k', label: '', group: 'nope', ask: 'maybe', values: [{ name: 'y', keywords: ['/[unclosed/'] }, { name: 'y' }], default: 'z' },
  ], derive: [{ if: { a: 'q' }, set: { missing: 'x' } }] });
  const { errors } = validateTaxonomy(bad);
  const has = (re) => assert.ok(errors.some((e) => re.test(e)), `应该报：${re}\n实际：${errors.join('\n')}`);
  has(/id 只能用小写英文/);
  has(/保留键/);
  has(/轴 id a 重复/);
  has(/缺少 label/);
  has(/group 只能是/);
  has(/ask 只能是/);
  has(/正则 .* 写错了/);
  has(/取值 y 重复/);
  has(/default（z）不在取值里/);
  has(/derive 第 1 条用到的轴 missing 不存在/);
  assert.throws(() => compileTaxonomy(bad), TaxonomyError);
  const warn = validateTaxonomy(topsLibrary({ axes: [{ id: 'x', key: 'x', label: 'X', ask: 'text', values: ['a', 'b'] }] })).warnings;
  assert.match(warn[0], /永远打不出来/);
});

test('关键词写法：整词、连字符/空格/连写都认、自动认复数、正则、中文', () => {
  const m = (kw, text) => { const re = compileKeyword(kw); re.lastIndex = 0; return re.test(text); };
  assert.ok(m('v neck', 'v-neck') && m('v neck', 'vneck') && m('v neck', 'v neck'));
  assert.ok(m('puff sleeve', 'puff sleeves'));
  assert.ok(m('dress', 'dresses'));
  assert.ok(!m('tan', 'elastane'), '整词');
  assert.ok(!m('mini', 'minimalist'));
  assert.ok(m('/\\blong (?!sleeve)\\w+ dress/', 'long boho dress') && !m('/\\blong (?!sleeve)\\w+ dress/', 'long sleeve dress'));
  assert.ok(m('雪纺', '夏季雪纺连衣裙'), '中文关键词按包含匹配');
});

test('通用：别的品类的库也能打标、出提示词和 schema、打分', () => {
  const tx = compileTaxonomy(topsLibrary(), { source: 'user' });
  const text = tagFromText('Black Floral Chiffon Blouse with Bow', '', tx);
  assert.equal(text.taxonomy, 'tops');
  assert.equal(text.all.top_type.value, '衬衫');
  assert.equal(text.all.color_family.value, '黑');
  assert.deepEqual(text.all.pattern.candidates, ['大花', '小花']);
  assert.equal(text.all.fabric.value, '雪纺');
  assert.deepEqual(text.decorations, ['bow']);
  const fields = planFields(text, { tx });
  assert.deepEqual(fields, ['p', 'ln', 'd', 'sp', 'u'], '款式、主色标题已定；材质只看文字；图案只说到大类要问；线条每次看图');
  assert.match(visionSystemPrompt(tx), /「女士上衣」/);
  assert.ok(!/材质/.test(visionSystemPrompt(tx)), '只看文字的轴不进提示词');
  assert.deepEqual(visionSchema(fields, { tx, text }).properties.p.enum, ['大花', '小花']);
  const merged = mergeTags(text, parseVisionTags({ p: '小花', ln: '柔', d: ['bow'], sp: true, u: [] }, tx, fields), {}, null, tx);
  assert.equal(merged.taxonomy, 'tops');
  assert.equal(merged.axes.pattern.value, '小花');
  assert.equal(merged.rulers.line, '柔');
  assert.deepEqual(funnelCoreOf(tx), ['top_type', 'color_family', 'pattern'], '库没写 funnel 就用核心轴');
  // 没写 scoring：核心轴等权
  const brand = Array.from({ length: 12 }, (_, i) => ({ axes: { top_type: { value: i % 3 ? '衬衫' : 'T恤' }, color_family: { value: '黑' }, pattern: { value: '小花' } } }));
  const lang = computeLanguage(brand, { brand: 'B', tx });
  assert.deepEqual(lang.dims.map((d) => d.id), ['top_type', 'color_family', 'pattern']);
  assert.equal(lang.taxonomy, 'tops');
  const s = scoreProduct(merged, lang);
  assert.ok(s.score > 0.8, `同语言的款分数高：${s.score}`);
  const res = evaluateProduct({ product: { title: 'x', cover_url: 'u', price: 30 }, tags: merged, match: s, coreAxes: funnelCoreOf(tx) });
  assert.equal(res.rounds[0].result, 'pass', `漏斗第 1 轮按这个库的核心轴算：${res.rounds[0].reason}`);
});

test('只说到大类（broad）：note 跟着候选发给模型；写明了具体值就听具体值；几处大类取共有的候选', () => {
  const lib = topsLibrary();
  lib.axes[2].broad = [
    { keywords: ['floral print'], values: ['大花', '小花'], note: '写明是印花' },
    { keywords: ['floral'], values: ['大花', '小花', '纯色'], note: '可能是立体花' },
  ];
  const tx = compileTaxonomy(lib);
  const p = (title) => extractFromText(tx, title).all.pattern;
  assert.deepEqual(p('Floral Blouse').candidates, ['大花', '小花', '纯色']);
  assert.equal(p('Floral Blouse').note, '可能是立体花');
  assert.deepEqual(p('Floral Print Blouse').candidates, ['大花', '小花'], 'floral print 包住 floral');
  assert.deepEqual(p('Floral Print Blouse, Floral Top').candidates, ['大花', '小花'], '两处都说：取共有的');
  assert.equal(p('Floral Print Blouse, Floral Top').note, '写明是印花', '说明用最窄那处的');
  assert.equal(p('Ditsy Floral Print Blouse').value, '小花');
  assert.equal(p('Ditsy Floral Print Blouse').candidates, undefined, '写明了 ditsy：不给候选');
  const text = extractFromText(tx, 'Floral Blouse');
  const fields = planFields(text, { tx });
  assert.match(visionUserText({ title: 'Floral Blouse', text, fields, tx }), /p 只在 大花\/小花\/纯色 里选（可能是立体花）/);
  const bad = topsLibrary();
  bad.axes[2].broad = [{ keywords: ['floral'], values: ['大花', '小花'], note: 3 }];
  assert.ok(validateTaxonomy(bad).errors.some((e) => /note 要写成一句话/.test(e)));
});

test('连衣裙的打分和以前一样（BuddyLove 公式的组合键不变）', () => {
  assert.deepEqual(scoreKeys({ sleeve_length: '无袖', color_family: '黑', color_saturation: '低饱和', motif: '纯色' }), {
    motif: '纯色', texture: '', sleeve: '无袖|无', dress_shape: '', color: '黑|低饱和|', length: '', collar: '',
  });
  assert.equal(scoreKeys({ sleeve_length: '短袖', sleeve_shape: '蓬起袖' }).sleeve, '短袖|蓬起袖');
  assert.equal(scoreKeys({ sleeve_shape: '蓬起袖' }).sleeve, '', '没有袖长不算袖子这一维');
  const lang = computeLanguage(Array.from({ length: 12 }, () => ({ axes: { motif: { value: '小碎花' }, texture: { value: '镂空花型' } } })), { brand: 'X' });
  assert.deepEqual(lang.signatureValues, { motif: ['小碎花'], texture: ['镂空花型'] });
  assert.equal(scoreProduct({ axes: { garment_type: { value: '连体裤' } } }, lang).tier, '排除', '连体裤、套装照旧排除');
});

test('读写：页面上加的库、覆盖内置库、删掉恢复、按项目/标题选库、坏文件不拖累别的库', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tkf-tx-'));
  const reg = createTaxonomyRegistry({ userDir: dir });
  assert.deepEqual(reg.list().map((t) => t.id), ['dress']);
  reg.save(JSON.stringify(topsLibrary()));
  assert.deepEqual(reg.list().map((t) => t.id).sort(), ['dress', 'tops']);
  assert.equal(reg.resolve({ id: 'tops' }).name, '女士上衣');
  assert.equal(reg.resolve({ category: '上衣' }).id, 'tops', '老项目按品类名/别名认');
  assert.equal(reg.resolve({ category: '连衣裙' }).id, 'dress');
  assert.equal(reg.resolve({ title: 'Women Floral Chiffon Blouse' }).id, 'tops', '品牌商品按标题认');
  assert.equal(reg.resolve({ title: 'Women Floral Midi Dress' }).id, 'dress');
  assert.equal(reg.resolve({ title: 'Something else' }).id, 'dress', '认不出用默认库');
  assert.throws(() => reg.save('{not json'), /不是合法的 JSON/);
  // 覆盖内置连衣裙库：加一个关键词
  const dress = JSON.parse(JSON.stringify(reg.raw('dress')));
  dress.axes.find((a) => a.id === 'sleeve_shape').values.find((v) => v.name === '飞飞袖').keywords.push('wing sleeve');
  reg.save(dress);
  const over = reg.get('dress');
  assert.equal(over.source, 'user');
  assert.equal(over.overrides, true);
  assert.equal(extractFromText(over, 'Wing Sleeve Dress').all.sleeve_shape.value, '飞飞袖');
  assert.equal(over.visionHash, defaultTaxonomy().visionHash, '只加关键词：看图缓存不失效');
  assert.deepEqual(reg.remove('dress'), { removed: true, restored: true });
  assert.equal(reg.get('dress').source, 'builtin', '删掉覆盖的那份就恢复内置');
  assert.equal(reg.remove('dress').removed, false, '内置库删不掉');
  // 坏文件
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'broken.json'), '{"id":"broken","name":"坏","axes":[]}');
  reg.reload();
  assert.equal(reg.problems()[0].file, 'broken.json');
  assert.ok(reg.get('tops') && reg.get('dress'));
});

test('接口：列表、检查、上传、试打、下载、删除；项目按选的库打标签编辑器', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tkf-txapi-'));
  const app = createApp(loadConfig({ DATA_DIR: dir, LOG_DIR: join(dir, 'logs'), PORT: '0', TRUST_LOOPBACK: '0' }));
  app.start();
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => { app.stop(); await new Promise((r) => app.server.close(r)); app.store.close(); });
  let cookie = '';
  const call = async (path, { method = 'GET', body, raw = false } = {}) => {
    const res = await fetch(base + path, { method, headers: { cookie, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    if (raw) return res;
    const data = await res.json();
    if (!res.ok) { const e = new Error(data.error); e.status = res.status; throw e; }
    return data;
  };
  await call('/api/auth/register', { method: 'POST', body: { username: 'alice', password: 'secret1' } });
  const list = await call('/api/taxonomies');
  assert.equal(list.defaultId, 'dress');
  assert.equal(list.taxonomies[0].source, 'builtin');
  const bad = await call('/api/taxonomies/validate', { method: 'POST', body: { text: '{"id":"x"}' } });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => /name/.test(e)));
  const okCheck = await call('/api/taxonomies/validate', { method: 'POST', body: { text: JSON.stringify(topsLibrary()) } });
  assert.equal(okCheck.ok, true);
  assert.equal(okCheck.summary.axes, 5);
  await assert.rejects(call('/api/taxonomies', { method: 'POST', body: { text: '{"id":"x"}' } }), /标签库有/);
  const saved = await call('/api/taxonomies', { method: 'POST', body: { text: JSON.stringify(topsLibrary()) } });
  assert.equal(saved.summary.id, 'tops');
  const tried = await call('/api/taxonomies/tops/test', { method: 'POST', body: { title: 'White Ditsy Cotton Tee' } });
  const axis = (id) => tried.axes.find((a) => a.id === id);
  assert.equal(axis('top_type').value, 'T恤');
  assert.equal(axis('pattern').settled, true);
  assert.equal(axis('fabric').asked, false);
  assert.deepEqual(tried.fields, ['ln', 'd', 'sp', 'u']);
  assert.match(tried.userText, /标题已确定/);
  const dl = await call('/api/taxonomies/tops/download', { raw: true });
  assert.match(dl.headers.get('content-disposition'), /attachment/);
  assert.equal((await dl.json()).id, 'tops');
  const tpl = await call('/api/taxonomies/template', { raw: true });
  assert.equal((await tpl.json()).format, 'tk-taxonomy/1');
  // 项目选库：编辑器拿到的是这个库的轴
  const { project } = await call('/api/projects', { method: 'POST', body: { name: '上衣项目', category: '女士上衣', params: { taxonomy: 'tops' } } });
  const detail = await call(`/api/projects/${project.id}`);
  assert.equal(detail.taxonomy.id, 'tops');
  assert.deepEqual(Object.keys(detail.taxonomy.groups.axes), ['top_type', 'color_family', 'pattern', 'fabric']);
  assert.deepEqual((await call('/api/taxonomies')).taxonomies.find((x) => x.id === 'tops').projects, ['上衣项目']);
  const cfg = await call('/api/config');
  assert.ok(cfg.taxonomies.some((x) => x.id === 'tops'));
  await assert.rejects(call('/api/taxonomies/dress', { method: 'DELETE' }), /内置标签库不能删/);
  await call('/api/taxonomies/tops', { method: 'DELETE' });
  assert.equal((await call(`/api/projects/${project.id}`)).taxonomy.id, 'dress', '库删了，项目退回默认库');
});
