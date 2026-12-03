// 品类标签库：每个品类一份 JSON。taxonomies/*.json 是内置的（随代码发布），data/taxonomies/*.json 是在「标签库」页面上加的，
// 同 id 时页面上加的优先（相当于改了内置库；删掉就恢复内置）。格式见 docs/标签库说明.md。
// 一份库里有：轴（键、名称、取值、看图要点）、每个取值在标题里的英文说法（关键词）、装饰工艺、签名词/反信号词、推导规则、品牌匹配打分的维度和权重。
// 打标时先用这里的关键词从标题里取值（免费、秒出），标题没写的轴才让本地视觉模型看图，模型看到的词表和看图要点也来自这里。
import { readFileSync, readdirSync, existsSync, mkdirSync, writeFileSync, rmSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { APP_DIR } from '../config.mjs';

export const FORMAT = 'tk-taxonomy/1';
export const BUILTIN_DIR = join(APP_DIR, 'taxonomies');
export const DEFAULT_ID = 'dress';
export const RESERVED_KEYS = ['d', 'sp', 'u'];
export const GROUPS = { axes: '属性', rulers: '风格尺子', extra: '其他属性' };
export const ASK = { both: '标题优先，标题没写再看图', vision: '每次都看图', text: '只从标题/描述取，不问模型' };
const MULTI_HIT = ['first', 'ask'];

export class TaxonomyError extends Error {
  constructor(errors, warnings = []) {
    super(`标签库有 ${errors.length} 处问题：${errors.slice(0, 4).join('；')}${errors.length > 4 ? '……' : ''}`);
    this.code = 'TAXONOMY_INVALID';
    this.errors = errors;
    this.warnings = warnings;
  }
}

/** 文字归一：小写、各种破折号变 -、弯引号变直引号、中英文括号变空格、连续空白合一。关键词和标题都先过一遍。 */
export function normalizeText(value) {
  return String(value ?? '').toLowerCase()
    .replace(/[‐-―−]/g, '-').replace(/[‘’′`]/g, "'")
    .replace(/[【】\[\]（）(){}《》「」]/g, ' ').replace(/\s+/g, ' ').trim();
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/**
 * 关键词 → 正则。两种写法：
 *  - 普通短语（推荐）：不分大小写、整词匹配；词之间的空格可以对上空格、连字符或不隔开（"v neck" 认 V-Neck / VNeck / v neck）；
 *    最后一个词自动认复数（sleeve → sleeves，dress → dresses）。中文关键词按原样包含匹配。
 *  - /正则/：原样当正则用（不分大小写），给需要“long 后面不是 sleeve”这类规则的场合。
 */
export function compileKeyword(keyword) {
  const k = String(keyword ?? '').trim();
  if (!k) return null;
  if (k.length > 2 && k.startsWith('/') && k.lastIndexOf('/') > 0) {
    return new RegExp(k.slice(1, k.lastIndexOf('/')), 'gi');
  }
  const words = normalizeText(k).split(/[\s\-_]+/).filter(Boolean);
  if (!words.length) return null;
  const body = words.map(escapeRe).join('[\\s\\-_]*');
  const start = /^[a-z0-9]/.test(words[0]) ? '\\b' : '';
  const end = /[a-z0-9]$/.test(words.at(-1)) ? '(?:e?s)?\\b' : '';
  return new RegExp(`${start}${body}${end}`, 'gi');
}

/** 签名词 / 反信号词：只要求词头对齐（embroider 认 embroidered，bow 不认 elbow）。 */
function compileWord(word) {
  const words = normalizeText(word).split(/[\s\-_]+/).filter(Boolean);
  if (!words.length) return null;
  return new RegExp(`${/^[a-z0-9]/.test(words[0]) ? '\\b' : ''}${words.map(escapeRe).join('[\\s\\-_]*')}`, 'i');
}

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const strList = (v) => (Array.isArray(v) ? v.map((x) => String(x ?? '').trim()).filter(Boolean) : []);

/** 检查一份库。返回 { errors, warnings }，errors 不为空就不能用。 */
export function validateTaxonomy(json) {
  const errors = [];
  const warnings = [];
  if (!isObj(json)) return { errors: ['不是 JSON 对象'], warnings };
  if (json.format && json.format !== FORMAT) errors.push(`format 应该是 ${FORMAT}`);
  if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(String(json.id || ''))) errors.push('id 只能用小写英文、数字、- 和 _（例如 dress、tops、swimwear）');
  if (!String(json.name || '').trim()) errors.push('缺少 name（品类中文名）');
  if (!Array.isArray(json.axes) || !json.axes.length) errors.push('axes 至少要有一个轴');
  const ids = new Set();
  const keys = new Set(RESERVED_KEYS);
  const valuesOf = {};
  const checkKeywords = (where, list) => {
    if (list != null && !Array.isArray(list)) { errors.push(`${where} 应该是数组`); return; }
    for (const kw of list || []) {
      if (typeof kw !== 'string' || !kw.trim()) { errors.push(`${where} 里有空关键词`); continue; }
      try { compileKeyword(kw); } catch (e) { errors.push(`${where} 的正则 ${kw} 写错了：${e.message}`); }
    }
  };
  for (const [i, axis] of (Array.isArray(json.axes) ? json.axes : []).entries()) {
    const at = `第 ${i + 1} 个轴${axis?.id ? `（${axis.id}）` : ''}`;
    if (!isObj(axis)) { errors.push(`${at} 不是对象`); continue; }
    if (!/^[a-z][a-z0-9_]{0,39}$/.test(String(axis.id || ''))) errors.push(`${at} 的 id 只能用小写英文、数字和 _`);
    else if (ids.has(axis.id)) errors.push(`轴 id ${axis.id} 重复`);
    ids.add(axis.id);
    if (!/^[a-z][a-z0-9]{0,5}$/.test(String(axis.key || ''))) errors.push(`${at} 的 key（给模型的短键）要 1–6 个小写字母/数字，且字母开头`);
    else if (keys.has(axis.key)) errors.push(`${at} 的 key ${axis.key} 重复或和保留键（d/sp/u）冲突`);
    keys.add(axis.key);
    if (!String(axis.label || '').trim()) errors.push(`${at} 缺少 label（中文名）`);
    if (axis.group != null && !GROUPS[axis.group]) errors.push(`${at} 的 group 只能是 ${Object.keys(GROUPS).join(' / ')}`);
    if (axis.ask != null && !ASK[axis.ask]) errors.push(`${at} 的 ask 只能是 ${Object.keys(ASK).join(' / ')}`);
    if (axis.multi_hit != null && !MULTI_HIT.includes(axis.multi_hit)) errors.push(`${at} 的 multi_hit 只能是 first / ask`);
    if (axis.prefer != null && !['text', 'vision'].includes(axis.prefer)) errors.push(`${at} 的 prefer 只能是 text / vision`);
    if (!Array.isArray(axis.values) || !axis.values.length) { errors.push(`${at} 至少要有一个取值`); continue; }
    const names = new Set();
    let kwCount = 0;
    for (const [j, v] of axis.values.entries()) {
      const name = String(isObj(v) ? v.name ?? '' : v ?? '').trim();
      if (!name) { errors.push(`${at} 第 ${j + 1} 个取值没有 name`); continue; }
      if (names.has(name)) errors.push(`${at} 的取值 ${name} 重复`);
      names.add(name);
      if (isObj(v)) {
        checkKeywords(`${at} 取值 ${name} 的 keywords`, v.keywords);
        checkKeywords(`${at} 取值 ${name} 的 weak`, v.weak);
        kwCount += (v.keywords || []).length + (v.weak || []).length;
        if (v.priority != null && !Number.isFinite(Number(v.priority))) errors.push(`${at} 取值 ${name} 的 priority 要是数字`);
      }
    }
    checkKeywords(`${at} 的 ignore`, axis.ignore);
    for (const [j, b] of (Array.isArray(axis.broad) ? axis.broad : []).entries()) {
      if (!isObj(b) || !Array.isArray(b.values) || b.values.length < 2) { errors.push(`${at} 的 broad 第 ${j + 1} 组要写成 { "keywords": [...], "values": [至少两个取值] }`); continue; }
      for (const v of b.values) if (!names.has(v)) errors.push(`${at} 的 broad 第 ${j + 1} 组用到的取值 ${v} 不存在`);
      checkKeywords(`${at} 的 broad 第 ${j + 1} 组`, b.keywords);
      if (b.note != null && typeof b.note !== 'string') errors.push(`${at} 的 broad 第 ${j + 1} 组的 note 要写成一句话（字符串）`);
      else if (typeof b.note === 'string' && b.note.length > 160) warnings.push(`${at} 的 broad 第 ${j + 1} 组的 note 有 ${b.note.length} 个字，太长会拖慢模型，建议 160 字以内`);
      kwCount += (b.keywords || []).length;
    }
    valuesOf[axis.id] = names;
    if (axis.default != null && !names.has(axis.default)) errors.push(`${at} 的 default（${axis.default}）不在取值里`);
    if ((axis.ask || 'both') === 'text' && !kwCount && axis.default == null) warnings.push(`${at} 只从文字取，但一个关键词都没有，永远打不出来`);
    else if ((axis.ask || 'both') === 'both' && !kwCount && axis.default == null) warnings.push(`${at} 没有关键词，每款都要看图`);
  }
  checkKeywords('ignore', json.ignore);
  checkKeywords('detect', json.detect);
  if (json.decorations != null) {
    const d = json.decorations;
    if (!isObj(d) || !Array.isArray(d.values)) errors.push('decorations 应该是 { key, label, values: [...] }');
    else {
      if (d.key != null && d.key !== 'd') errors.push('decorations 的 key 固定是 d');
      const seen = new Set();
      for (const v of d.values) {
        const name = String(isObj(v) ? v.name ?? '' : v ?? '').trim();
        if (!/^[a-z0-9][a-z0-9-]{0,23}$/.test(name)) errors.push(`装饰工艺 ${name || '（空）'} 的 name 只能用小写英文、数字和 -`);
        else if (seen.has(name)) errors.push(`装饰工艺 ${name} 重复`);
        seen.add(name);
        if (isObj(v)) checkKeywords(`装饰工艺 ${name} 的 keywords`, v.keywords);
      }
    }
  }
  for (const [i, rule] of (Array.isArray(json.derive) ? json.derive : []).entries()) {
    if (!isObj(rule?.if) || !isObj(rule?.set)) { errors.push(`derive 第 ${i + 1} 条要写成 { "if": {...}, "set": {...} }`); continue; }
    for (const [axis, value] of [...Object.entries(rule.if), ...Object.entries(rule.set)]) {
      if (!valuesOf[axis]) { errors.push(`derive 第 ${i + 1} 条用到的轴 ${axis} 不存在`); continue; }
      for (const v of [value].flat()) if (!valuesOf[axis].has(v)) errors.push(`derive 第 ${i + 1} 条：${axis} 没有取值 ${v}`);
    }
  }
  if (json.scoring != null) {
    const dims = json.scoring?.dims;
    if (!Array.isArray(dims) || !dims.length) errors.push('scoring.dims 至少要有一维');
    else {
      const dimIds = new Set();
      for (const [i, dim] of dims.entries()) {
        if (!/^[a-z][a-z0-9_]*$/.test(String(dim?.id || ''))) errors.push(`scoring 第 ${i + 1} 维的 id 只能用小写英文`);
        else if (dimIds.has(dim.id)) errors.push(`scoring 维度 ${dim.id} 重复`);
        dimIds.add(dim?.id);
        if (!(Number(dim?.weight) > 0)) errors.push(`scoring 维度 ${dim?.id} 的 weight 要大于 0`);
        if (!Array.isArray(dim?.axes) || !dim.axes.length) errors.push(`scoring 维度 ${dim?.id} 要列出用哪些轴`);
        for (const axis of dim?.axes || []) if (!valuesOf[axis]) errors.push(`scoring 维度 ${dim.id} 用到的轴 ${axis} 不存在`);
      }
    }
  }
  return { errors, warnings };
}

function compileMatchers(list, value, weak) {
  return strList(list).map((kw) => ({ value, weak, kw, re: compileKeyword(kw) })).filter((m) => m.re);
}

/** 只看图、看完放进提示词的那部分内容的指纹：词表或看图要点变了，看图缓存就失效；只改关键词不影响看图缓存。 */
function visionHash(tx) {
  const part = {
    name: tx.name, note: tx.modelNote,
    axes: tx.axisList.filter((id) => tx.axes[id].ask !== 'text').map((id) => { const a = tx.axes[id]; return [id, a.key, a.label, a.hint, a.valueDefs.map((v) => [v.name, v.hint])]; }),
    d: tx.decorations?.values || [],
  };
  return createHash('sha1').update(JSON.stringify(part)).digest('hex').slice(0, 10);
}

/** 检查并编译一份库，出错抛 TaxonomyError。 */
export function compileTaxonomy(json, { source = 'builtin', file = '' } = {}) {
  const { errors, warnings } = validateTaxonomy(json);
  if (errors.length) throw new TaxonomyError(errors, warnings);
  const axes = {};
  const axisList = [];
  const keys = {};
  const keyOf = {};
  const groups = { axes: {}, rulers: {}, extra: {} };
  for (const raw of json.axes) {
    const valueDefs = raw.values.map((v, i) => (isObj(v)
      ? { name: String(v.name).trim(), en: v.en || '', hint: v.hint || '', label: v.label || '', priority: Number(v.priority) || 0, order: i, keywords: strList(v.keywords), weak: strList(v.weak) }
      : { name: String(v).trim(), en: '', hint: '', label: '', priority: 0, order: i, keywords: [], weak: [] }));
    const axis = {
      id: raw.id, key: raw.key, label: raw.label, group: raw.group || 'axes', ask: raw.ask || 'both', prefer: raw.prefer || 'text',
      core: Boolean(raw.core), multiHit: raw.multi_hit || 'first', hint: raw.hint || '', default: raw.default ?? null, titleOnly: Boolean(raw.title_only),
      values: valueDefs.map((v) => v.name), valueDefs,
      matchers: [
        ...valueDefs.flatMap((v) => [...compileMatchers(v.keywords, v.name, false), ...compileMatchers(v.weak, v.name, true)]),
        // broad：标题只说到大类（floral 没说是印花还是立体花），命中后这几个取值都是候选，让模型看图在里面选；note 跟着候选一起发给模型
        ...(Array.isArray(raw.broad) ? raw.broad : []).flatMap((b) => strList(b.keywords).map((kw) => ({ values: [...b.values], weak: false, broad: true, note: typeof b.note === 'string' ? b.note.trim() : '', kw, re: compileKeyword(kw) }))).filter((m) => m.re),
      ],
      broad: (Array.isArray(raw.broad) ? raw.broad : []).map((b) => ({ keywords: strList(b.keywords), values: [...b.values], note: typeof b.note === 'string' ? b.note.trim() : '' })),
      ignore: strList(raw.ignore).map(compileKeyword).filter(Boolean),
    };
    axes[axis.id] = axis;
    axisList.push(axis.id);
    keys[axis.key] = [axis.group, axis.id];
    keyOf[axis.id] = axis.key;
    groups[axis.group][axis.id] = { label: axis.label, values: axis.values };
  }
  const dec = isObj(json.decorations) ? json.decorations : null;
  const decValues = dec ? dec.values.map((v) => (isObj(v) ? { name: v.name, label: v.label || v.name, keywords: strList(v.keywords) } : { name: String(v), label: String(v), keywords: [] })) : [];
  const decorations = dec ? {
    key: 'd', label: dec.label || '装饰工艺', max: Math.max(1, Number(dec.max) || 6),
    values: decValues.map((v) => v.name), labels: Object.fromEntries(decValues.map((v) => [v.name, v.label])),
    matchers: decValues.flatMap((v) => compileMatchers(v.keywords.length ? v.keywords : [v.name], v.name, false)),
  } : null;
  const scoring = isObj(json.scoring) && Array.isArray(json.scoring.dims) ? {
    dims: json.scoring.dims.map((d) => ({ id: d.id, label: d.label || d.id, weight: Number(d.weight), axes: [...d.axes], fill: isObj(d.fill) ? { ...d.fill } : {} })),
    thresholds: { a: 0.72, b: 0.62, c: 0.5, ...(json.scoring.thresholds || {}) },
    signature: isObj(json.scoring.signature) ? json.scoring.signature : {},
    exclude: isObj(json.scoring.exclude) ? json.scoring.exclude : {},
  } : null;
  const tx = {
    id: json.id, name: json.name, version: String(json.version || ''), description: json.description || '', source, file,
    aliases: strList(json.aliases), modelNote: json.model_note || '',
    detect: strList(json.detect).map(compileKeyword).filter(Boolean),
    ignore: strList(json.ignore).map(compileKeyword).filter(Boolean),
    axes, axisList, keys, keyOf, groups,
    core: axisList.filter((id) => axes[id].core),
    decorations,
    signatureWords: strList(json.signature_words).map((w) => ({ word: w, re: compileWord(w) })).filter((x) => x.re),
    negativeWords: strList(json.negative_words).map((w) => ({ word: w, re: compileWord(w) })).filter((x) => x.re),
    derive: (json.derive || []).map((r) => ({ if: r.if, set: r.set, weak: Boolean(r.weak) })),
    scoring,
    funnel: isObj(json.funnel) ? json.funnel : null,
    warnings,
    raw: json,
  };
  tx.visionHash = visionHash(tx);
  return tx;
}

// ---------- 从标题/描述取值 ----------

function stripIgnored(text, patterns) {
  let out = text;
  for (const re of patterns) { re.lastIndex = 0; out = out.replace(re, (m) => ` ${'~'.repeat(Math.max(1, m.length - 2))} `); }
  return out;
}

function findHits(text, matchers) {
  const hits = [];
  for (const m of matchers) {
    m.re.lastIndex = 0;
    let r;
    while ((r = m.re.exec(text))) {
      if (!r[0]) { m.re.lastIndex += 1; continue; }
      for (const value of m.values || [m.value]) hits.push({ value, weak: m.weak, broad: Boolean(m.broad), size: m.values?.length || 1, note: m.note || '', start: r.index, end: r.index + r[0].length, text: r[0].trim() });
    }
  }
  // 被另一个取值更长的命中整个包住的不算（ditsy floral 里的 floral、lace up 里的 lace、shirt dress 里的 dress）
  return hits.filter((h) => !hits.some((g) => g !== h && g.value !== h.value && g.start <= h.start && g.end >= h.end && g.end - g.start > h.end - h.start));
}

const spanOf = (h) => `${h.start}:${h.end}`;

/** 大类命中（broad）互相收窄：标题另外写明了大类里的某个值，就听写明的；同一标题几处大类命中，取它们共有的候选。 */
function narrowBroad(allHits) {
  // ditsy floral print 里的 ditsy floral、hibiscus floral print 里的 hibiscus：写明了是哪一个，这处大类命中就不算了
  const specific = new Set(allHits.filter((h) => !h.broad && !h.weak).map((h) => h.value));
  const refined = new Set(allHits.filter((h) => h.broad && specific.has(h.value)).map(spanOf));
  let hits = refined.size ? allHits.filter((h) => !(h.broad && refined.has(spanOf(h)))) : allHits;
  // Floral Print ... Floral Dress：两处都说的是同一件，候选取交集（大花卉/小碎花）；交集为空就不收窄
  const sets = new Map();
  for (const h of hits) if (h.broad) (sets.get(spanOf(h)) || sets.set(spanOf(h), new Set()).get(spanOf(h))).add(h.value);
  if (sets.size > 1) {
    const common = [...sets.values()].reduce((a, b) => new Set([...a].filter((v) => b.has(v))));
    if (common.size) hits = hits.filter((h) => !h.broad || common.has(h.value));
  }
  return hits;
}

function resolveAxis(axis, allHits) {
  const hits = narrowBroad(allHits);
  if (!hits.length) return null;
  const strong = hits.filter((h) => !h.weak);
  const pool = strong.length ? strong : hits;
  const firstAt = new Map();
  for (const h of pool) if (!firstAt.has(h.value) || firstAt.get(h.value).start > h.start) firstAt.set(h.value, h);
  const defs = Object.fromEntries(axis.valueDefs.map((v) => [v.name, v]));
  const byPosition = [...firstAt.values()].sort((a, b) => a.start - b.start);
  const ranked = [...byPosition].sort((a, b) => (defs[b.value]?.priority || 0) - (defs[a.value]?.priority || 0) || a.start - b.start);
  const top = ranked[0];
  const entry = { value: top.value, conf: strong.length ? 0.85 : 0.5, source: 'text', hit: top.text.toLowerCase() };
  if (!strong.length) entry.weak = true;
  if (byPosition.length > 1 && (axis.multiHit === 'ask' || pool.some((h) => h.broad))) {
    entry.weak = true; entry.conf = 0.5; entry.candidates = byPosition.map((h) => h.value);
    // 说明跟着最窄的那处大类命中走（Floral Print 和 Floral 都有时，用“写明是印花”那句）
    const note = pool.filter((h) => h.broad && h.note).sort((a, b) => a.size - b.size)[0]?.note;
    if (note) entry.note = note;
  }
  return entry;
}

/**
 * 按库从标题（和描述）里取值。
 * 规则：标题里的命中是“强”的（直接定下来，不再问模型）；只在描述里出现、关键词本身是 weak、或者同一轴命中了几个互相矛盾的值（multi_hit: ask）的，是“弱”的
 * （先填上，但还要问模型，模型答了听模型）。title_only 的轴（如主色）不看描述。
 * 返回 { taxonomy, all: {轴: 条目}, axes / rulers / extra（按组分开的同一批条目）, decorations, signatureWords, negativeWords }。
 */
export function extractFromText(tx, title = '', description = '') {
  const t = normalizeText(title);
  const d = normalizeText(description).slice(0, 3000);
  const tBase = stripIgnored(t, tx.ignore);
  const dBase = stripIgnored(d, tx.ignore);
  const all = {};
  for (const id of tx.axisList) {
    const axis = tx.axes[id];
    if (!axis.matchers.length && axis.default == null) continue;
    let entry = resolveAxis(axis, findHits(stripIgnored(tBase, axis.ignore), axis.matchers));
    if (!entry && dBase && !axis.titleOnly) {
      entry = resolveAxis(axis, findHits(stripIgnored(dBase, axis.ignore), axis.matchers));
      if (entry) { entry.weak = true; entry.conf = Math.min(entry.conf, 0.5); entry.from = 'description'; }
    }
    if (!entry && axis.default != null) entry = { value: axis.default, conf: 0.7, source: 'default' };
    if (entry) all[id] = entry;
  }
  for (const rule of tx.derive) {
    const ok = Object.entries(rule.if).every(([axis, v]) => all[axis] && !all[axis].weak && [v].flat().includes(all[axis].value));
    if (!ok) continue;
    for (const [axis, value] of Object.entries(rule.set)) {
      if (all[axis] && !all[axis].weak) continue;
      all[axis] = { value, conf: rule.weak ? 0.5 : 0.8, source: 'text', derived: true, ...(rule.weak ? { weak: true } : {}) };
    }
  }
  const decorations = [];
  if (tx.decorations) {
    for (const h of findHits(`${tBase} | ${dBase}`, tx.decorations.matchers)) if (!decorations.includes(h.value)) decorations.push(h.value);
  }
  const both = `${t} ${d}`;
  const signatureWords = tx.signatureWords.filter((w) => w.re.test(both)).map((w) => w.word);
  const negativeWords = tx.negativeWords.filter((w) => w.re.test(both)).map((w) => w.word);
  const byGroup = { axes: {}, rulers: {}, extra: {} };
  for (const [id, entry] of Object.entries(all)) byGroup[tx.axes[id].group][id] = entry;
  return { taxonomy: tx.id, all, ...byGroup, decorations, signatureWords, negativeWords };
}

/** 标题是不是这个品类（看 detect 关键词）。 */
export function detects(tx, title = '') {
  const t = normalizeText(title);
  return tx.detect.some((re) => { re.lastIndex = 0; return re.test(t); });
}

/** 页面上展示用的摘要。 */
export function summarize(tx) {
  const axes = tx.axisList.map((id) => tx.axes[id]);
  return {
    id: tx.id, name: tx.name, version: tx.version, description: tx.description, source: tx.source, aliases: tx.aliases,
    axes: axes.length, values: axes.reduce((n, a) => n + a.values.length, 0),
    keywords: axes.reduce((n, a) => n + a.valueDefs.reduce((m, v) => m + v.keywords.length + v.weak.length, 0) + a.broad.reduce((m, b) => m + b.keywords.length, 0), 0) + (tx.decorations?.matchers.length || 0),
    asked: axes.filter((a) => a.ask !== 'text').length, decorations: tx.decorations?.values.length || 0, scoring: Boolean(tx.scoring), warnings: tx.warnings,
  };
}

/** 给前端标签编辑器用：每组的轴、取值和英文。 */
export function editorView(tx) {
  return {
    id: tx.id, name: tx.name,
    groups: Object.fromEntries(Object.keys(GROUPS).map((g) => [g, Object.fromEntries(tx.axisList.filter((id) => tx.axes[id].group === g).map((id) => [id, { label: tx.axes[id].label, values: tx.axes[id].values }]))])),
    decorations: tx.decorations ? tx.decorations.values.map((v) => ({ name: v, label: tx.decorations.labels[v] })) : [],
  };
}

/** 新品类的空白模板（页面上“下载模板”）。 */
export function templateTaxonomy() {
  return {
    format: FORMAT, id: 'new-category', name: '新品类', version: new Date().toISOString().slice(0, 10),
    description: '一句话说明这个库管哪个品类。', aliases: ['新品类'], detect: ['keyword in title'],
    model_note: '只看主体那件商品，不看背景和配饰。', ignore: ['black friday', 'check size chart'],
    axes: [
      { id: 'garment_type', key: 'g', label: '品类', group: 'axes', ask: 'both', multi_hit: 'first', hint: '是不是这个品类',
        values: [{ name: '本品类', keywords: ['keyword'] }, { name: '其他', priority: 1, keywords: ['other keyword'] }] },
      { id: 'color_family', key: 'c', label: '主色', group: 'axes', ask: 'both', core: true, multi_hit: 'ask', title_only: true, hint: '面积最大的颜色',
        values: [{ name: '黑', keywords: ['black'] }, { name: '白', keywords: ['white', 'ivory'] }, { name: '多色', keywords: ['multicolor'] }] },
      { id: 'style_point', key: 'p', label: '某个款式轴', group: 'axes', ask: 'both', core: true, multi_hit: 'ask', hint: '看图时看哪里',
        values: [{ name: '取值A', hint: '图上长什么样', keywords: ['english phrase a'], weak: ['vague word a'] }, { name: '取值B', keywords: ['english phrase b'] }] },
      { id: 'material', key: 'mt', label: '材质成分', group: 'axes', ask: 'text', hint: '图上看不出，只从文字取',
        values: [{ name: '棉', keywords: ['cotton'] }, { name: '涤纶', keywords: ['polyester'] }] },
    ],
    decorations: { key: 'd', label: '装饰工艺', max: 6, values: [{ name: 'lace', label: '蕾丝', keywords: ['lace'] }] },
    signature_words: [], negative_words: [], derive: [],
    scoring: { dims: [{ id: 'style_point', label: '款式', weight: 0.6, axes: ['style_point'] }, { id: 'color', label: '色彩', weight: 0.4, axes: ['color_family'] }], thresholds: { a: 0.72, b: 0.62, c: 0.5 } },
  };
}

// ---------- 读写：内置 + 页面上加的 ----------

function readJson(file) { return JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, '')); }

/** 把上传的内容（对象或 JSON 文本）解析成对象；解析失败抛 TaxonomyError。 */
export function parseTaxonomyInput(input) {
  if (isObj(input)) return input;
  try { return JSON.parse(String(input ?? '').replace(/^﻿/, '')); } catch (e) { throw new TaxonomyError([`不是合法的 JSON：${e.message}`]); }
}

let builtinDefault = null;
/** 内置的默认库（连衣裙），模块加载时同步读一次；tagging.mjs 的默认值和旧接口都用它。 */
export function defaultTaxonomy() {
  if (!builtinDefault) builtinDefault = compileTaxonomy(readJson(join(BUILTIN_DIR, `${DEFAULT_ID}.json`)), { source: 'builtin', file: `${DEFAULT_ID}.json` });
  return builtinDefault;
}

export function createTaxonomyRegistry({ builtinDir = BUILTIN_DIR, userDir = '', defaultId = DEFAULT_ID } = {}) {
  let state = null;
  const load = () => {
    const map = new Map();
    const problems = [];
    const scan = (dir, source) => {
      if (!dir || !existsSync(dir)) return;
      for (const name of readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
        try {
          const json = readJson(join(dir, name));
          const tx = compileTaxonomy(json, { source, file: name });
          if (source === 'user' && map.get(tx.id)?.source === 'builtin') tx.overrides = true;
          map.set(tx.id, tx);
        } catch (e) { problems.push({ file: name, source, error: e.message, errors: e.errors || [e.message] }); }
      }
    };
    scan(builtinDir, 'builtin');
    scan(userDir, 'user');
    state = { map, problems };
    return state;
  };
  const s = () => state || load();
  const api = {
    reload: () => { load(); return api; },
    list: () => [...s().map.values()].map((tx) => ({ ...summarize(tx), overrides: Boolean(tx.overrides), builtin: existsSync(join(builtinDir, `${tx.id}.json`)) })),
    problems: () => s().problems,
    get: (id) => s().map.get(String(id || '')) || null,
    getDefault: () => s().map.get(defaultId) || [...s().map.values()][0] || defaultTaxonomy(),
    /** 原始 JSON（下载、编辑用）。 */
    raw: (id) => api.get(id)?.raw || null,
    /** 按 id → 项目品类（名称/别名）→ 标题 detect → 默认库 的顺序找。 */
    resolve({ id = '', category = '', title = '' } = {}) {
      if (id && api.get(id)) return api.get(id);
      const c = normalizeText(category);
      if (c) for (const tx of s().map.values()) if ([tx.id, tx.name, ...tx.aliases].some((a) => normalizeText(a) === c)) return tx;
      if (title) {
        const hits = [...s().map.values()].filter((tx) => detects(tx, title));
        if (hits.length === 1) return hits[0];
        if (hits.length > 1) return hits.find((tx) => tx.id === defaultId) || hits[0];
      }
      return api.getDefault();
    },
    /** 存一份库（新增或覆盖），先检查；返回编译好的库。 */
    save(input) {
      if (!userDir) throw new Error('没有配置标签库目录');
      const json = parseTaxonomyInput(input);
      if (!json.format) json.format = FORMAT;
      const tx = compileTaxonomy(json, { source: 'user', file: `${json.id}.json` });
      mkdirSync(userDir, { recursive: true });
      const file = join(userDir, `${tx.id}.json`);
      writeFileSync(`${file}.tmp`, `${JSON.stringify(json, null, 2)}\n`);
      renameSync(`${file}.tmp`, file);
      load();
      return api.get(tx.id);
    },
    /** 删掉页面上加的那份（内置库删不掉；删掉覆盖内置库的那份就恢复内置）。 */
    remove(id) {
      const file = userDir ? join(userDir, `${id}.json`) : '';
      if (!file || !existsSync(file)) return { removed: false, builtin: Boolean(api.get(id)) };
      rmSync(file);
      load();
      return { removed: true, restored: Boolean(api.get(id)) };
    },
  };
  return api;
}
