// 打标方案 v3：标题优先 + 品类标签库。
// 采集回来的标题是卖家写的卖点，几乎都和图一致，所以：
//  1) 先按品类标签库（taxonomies/*.json，见 domain/taxonomy.mjs）从标题里取值：免费、秒出。
//     标题里明确写了的轴（“强命中”）直接定下来，不再问模型——标题写 Puff Sleeve 就是蓬起袖。
//  2) 标题没写的轴才让本地视觉模型看图补，一次把图和标题都给它，只让它输出还没定的键（输出越短越快）。
//     标题只说到大类的（floral 不分大花小花）或同时写了几个矛盾值的（Black/White），只让模型在这几个候选里选。
//     只在描述里出现、或者关键词本身含糊的（flowy → 收腰扩摆）是“弱命中”：先填上，模型答了听模型。
//  3) 标题写了、模型也答了而且不一样（只在库里把某轴设成 ask: vision 时会出现）：默认听标题，记进待复核；库里 prefer: vision 的轴听图。
//  4) 模型自己拿不准的核心轴 ≥2 个时，用更大的图（必要时加第二张图）只就这几个轴再问一次。
//  5) 同一张图按“图片内容 + 标签库的看图部分”缓存；品牌商品按品牌轮流看图，分布稳定就停（自适应抽样）；跑之前估时间、可以给时间上限。
// 品类不同用不同的库：项目在新建时选库，品牌商品按标题自动认品类（认不出用默认的连衣裙库）。
import { defaultTaxonomy, extractFromText } from './taxonomy.mjs';

const DEFAULT = defaultTaxonomy();
const txOf = (tx) => tx || DEFAULT;

// 旧接口：默认库（连衣裙）的轴和词表，给还没按项目区分品类的地方用
export const AXES = DEFAULT.groups.axes;
export const RULERS = DEFAULT.groups.rulers;
export const EXTRA = DEFAULT.groups.extra;
export const KEYS = DEFAULT.keys;
export const CORE_AXES = DEFAULT.core;
export const DECORATIONS = DEFAULT.decorations?.values || [];
export const SIGNATURE_WORDS = DEFAULT.signatureWords.map((w) => w.word);
export const HARD_NEGATIVE = DEFAULT.negativeWords.map((w) => w.word);
export const TAG_PROMPT_VERSION = 3;

const MANUAL_SOURCES = ['manual', 'imported'];
const SEEN_SOURCES = ['vision', 'both', 'recheck', ...MANUAL_SOURCES];

/** 标题/描述关键词打标。返回 { taxonomy, all, axes, rulers, extra, decorations, signatureWords, negativeWords }，每个轴是 { value, conf, source, hit, weak?, candidates? }。 */
export function tagFromText(title = '', description = '', tx) {
  return extractFromText(txOf(tx), title, description);
}

const textEntry = (text, id) => text?.all?.[id] || text?.axes?.[id] || text?.rulers?.[id] || text?.extra?.[id] || null;
/** 标题已经定下来的（强命中、默认值、推导出来的强值）。 */
export const textSettled = (entry) => Boolean(entry?.value) && !entry.weak;

/**
 * 这一款要让模型输出哪些短键。
 * ask=text 的轴从不问；ask=vision 的轴每次都问；ask=both 的轴标题没定下来才问。all=true 时 text 以外的轴全问（核对看图能力用）。
 * d（装饰工艺）/ sp（3 秒卖点）/ u（拿不准）总是要。
 */
export function planFields(text = {}, { all = false, tx } = {}) {
  const t = txOf(tx);
  const keys = t.axisList.filter((id) => {
    const ax = t.axes[id];
    if (ax.ask === 'text') return false;
    if (all || ax.ask === 'vision') return true;
    return !textSettled(textEntry(text, id));
  }).map((id) => t.keyOf[id]);
  return [...keys, ...(t.decorations ? ['d'] : []), 'sp', 'u'];
}

/** 系统提示词：同一个库每款都一样，放在最前面，本地模型可以复用这段的计算缓存。 */
export function visionSystemPrompt(tx) {
  const t = txOf(tx);
  const visual = t.axisList.filter((id) => t.axes[id].ask !== 'text');
  const lines = visual.map((id) => {
    const a = t.axes[id];
    const values = a.valueDefs.map((v) => (v.hint && v.hint.length <= 40 && a.valueDefs.length <= 8 ? `${v.name}=${v.hint}` : v.name)).join(a.valueDefs.some((v) => v.hint) && a.valueDefs.length <= 8 ? '；' : '/');
    return `${a.key} ${a.label}：${values}${a.hint ? `｜${a.hint}` : ''}`;
  });
  let example = t.raw.model_example;
  if (!example || typeof example !== 'object') {
    example = {};
    for (const id of (t.core.length ? t.core : visual).filter((x) => t.axes[x].ask !== 'text').slice(0, 4)) example[t.keyOf[id]] = t.axes[id].values[0];
    if (t.decorations) example.d = t.decorations.values.slice(0, 1);
    Object.assign(example, { sp: true, u: [] });
  }
  return `你是服装电商的视觉打标员，这一批商品是「${t.name}」。每次给你商品图和它的标题，你只给“要输出的键”选值。
规则：
1. 标题是卖家写的卖点，一般是准的。标题已经写明的属性已经替你填好了（列在“标题已确定”里），不用判断、不要输出。
2. 要输出的键都看图判断。${t.modelNote || '只看主体那件商品，不看背景和配饰。'}
3. 给了“候选”的键，只在候选里选一个。
4. 只能用词表里的原词，不自造词；看不准就选最接近的，并把这个键写进 u。
5. 只输出一行 JSON，只含要输出的键，不解释、不换行、不加代码块。
词表（键 名称：取值｜看哪里）：
${lines.join('\n')}
${t.decorations ? `d ${t.decorations.label}（数组，可空，最多 ${t.decorations.max} 个）：${t.decorations.values.map((v) => `${v} ${t.decorations.labels[v]}`).join('/')}\n` : ''}sp 3 秒内能否看出卖点：true/false
u 拿不准的键（数组，通常为空）
示例：${JSON.stringify(example)}`;
}

/** 候选：标题只说到大类或写了几个矛盾值时，模型只在这几个里选。 */
function candidatesFor(text, id, tx) {
  const e = textEntry(text, id);
  const list = (e?.candidates || []).filter((v) => tx.axes[id].values.includes(v));
  return list.length >= 2 ? list : null;
}

/** 每款的用户消息文字：标题、描述、标题已确定的轴、要输出的键（带候选）。 */
export function visionUserText({ title = '', description = '', text = {}, fields, recheck = null, tx } = {}) {
  const t = txOf(tx);
  const asked = fields || planFields(text, { tx: t });
  const parts = [`标题：${String(title).replace(/\s+/g, ' ').slice(0, 220)}`];
  const desc = String(description || '').replace(/\s+/g, ' ').trim();
  if (desc) parts.push(`描述：${desc.slice(0, 300)}`);
  if (recheck) {
    parts.push(`复核：上一轮这几个轴拿不准或有争议，请放大看图后重新判断——${recheck.map((r) => `${r.key} ${t.axes[r.axis]?.label || r.axis}（${r.note}）`).join('；')}`);
    parts.push(`要输出的键：${recheck.map((r) => r.key).join(',')},u`);
    return parts.join('\n');
  }
  const settled = t.axisList
    .filter((id) => t.axes[id].ask !== 'text' && !asked.includes(t.keyOf[id]))
    .map((id) => [id, textEntry(text, id)]).filter(([, e]) => textSettled(e) && e.source !== 'default')
    .map(([id, e]) => `${t.axes[id].label}=${e.value}${e.hit ? `（${e.hit}）` : ''}`);
  if (settled.length) parts.push(`标题已确定（不用输出）：${settled.join('；')}`);
  const hints = asked.filter((k) => t.keys[k]).map((k) => [k, candidatesFor(text, t.keys[k][1], t), textEntry(text, t.keys[k][1])?.note])
    .filter(([, c]) => c).map(([k, c, note]) => `${k} 只在 ${c.join('/')} 里选${note ? `（${note}）` : ''}`);
  if (hints.length) parts.push(`候选：${hints.join('；')}`);
  parts.push(`要输出的键：${asked.join(',')}`);
  return parts.join('\n');
}

/** 给支持 json_schema 的接口用：取值限定在词表（或候选）里（LM Studio 用语法约束采样，输出一定合法）。 */
export function visionSchema(fields, { tx, text = null } = {}) {
  const t = txOf(tx);
  const properties = {};
  for (const k of fields || planFields({}, { tx: t })) {
    if (t.keys[k]) properties[k] = { type: 'string', enum: (text && candidatesFor(text, t.keys[k][1], t)) || t.axes[t.keys[k][1]].values };
    else if (k === 'd' && t.decorations) properties.d = { type: 'array', items: { type: 'string', enum: t.decorations.values }, maxItems: t.decorations.max };
    else if (k === 'sp') properties.sp = { type: 'boolean' };
    else if (k === 'u') properties.u = { type: 'array', items: { type: 'string', enum: Object.keys(t.keys) }, maxItems: 8 };
  }
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false };
}

function normalizeValue(axis, value) {
  const v = String(value ?? '').trim();
  if (!axis || !v) return '';
  if (axis.values.includes(v)) return v;
  const lower = v.toLowerCase();
  const byEn = axis.valueDefs.find((d) => d.name.toLowerCase() === lower || (d.en && d.en.toLowerCase() === lower));
  if (byEn) return byEn.name;
  if (axis.values.includes('无') && /^(none|no|无|没有)$/i.test(v)) return '无';
  return '';
}

/**
 * 解析视觉模型返回，丢掉词表外的值。认 v2/v3 短键（{"s":"收腰扩摆",…,"u":["n"]}）和旧版长格式（{"axes":{…},"rulers":{…}}）。
 * fields 给了就只认这几个键。返回 { all, axes, rulers, extra, decorations, sellingPoint3s, unsure, keys }，keys 是模型实际给了值的短键。
 */
export function parseVisionTags(json, tx, fields = null) {
  const t = txOf(tx);
  const out = { all: {}, axes: {}, rulers: {}, extra: {}, decorations: [], sellingPoint3s: null, unsure: [], keys: [] };
  if (!json || typeof json !== 'object') return out;
  // 只认这次问了的键：没问的轴（标题已经定下来的）模型就算多答了也不要
  const asked = fields ? new Set(fields) : null;
  const unsureKeys = new Set((Array.isArray(json.u) ? json.u : []).map((k) => String(k).trim()));
  const put = (id, raw, conf) => {
    const ax = t.axes[id];
    if (asked && !asked.has(ax.key)) return;
    const value = normalizeValue(ax, raw);
    if (!value || out.all[id]) return;
    const unsure = unsureKeys.has(ax.key) || unsureKeys.has(id);
    out.all[id] = { value, conf: unsure ? 0.45 : conf, source: 'vision' };
    if (ax.group === 'axes') out.axes[id] = out.all[id]; else out[ax.group][id] = value;
    if (unsure) out.unsure.push(id);
    out.keys.push(ax.key);
  };
  for (const [k, [, id]] of Object.entries(t.keys)) if (k in json) put(id, json[k], 0.8);
  // 旧版长格式
  for (const id of t.axisList) {
    const raw = json.axes?.[id] ?? json.rulers?.[id] ?? (t.axes[id].group === 'extra' ? json[id] : undefined);
    if (raw == null) continue;
    put(id, typeof raw === 'object' ? raw?.value : raw, Math.max(0, Math.min(1, Number(raw?.conf ?? 0.7) || 0.7)));
  }
  const decorations = Array.isArray(json.d) ? json.d : (Array.isArray(json.decorations) ? json.decorations : []);
  const allowed = t.decorations ? new Set(t.decorations.values) : null;
  out.decorations = [...new Set(decorations.map((d) => String(d).toLowerCase().trim()).filter((d) => d && (!allowed || allowed.has(d))))].slice(0, 10);
  const sp = typeof json.sp === 'boolean' ? json.sp : json.selling_point_3s;
  out.sellingPoint3s = typeof sp === 'boolean' ? sp : null;
  return out;
}

const plain = (entry) => (entry && typeof entry === 'object' ? entry.value : entry) || '';

/**
 * 合并标题结果和看图结果（标题优先）。
 *  - 标题定下来的轴：用标题；模型也答了且不一样，默认仍听标题（库里 prefer: vision 的轴听图），记进 review。
 *  - 标题只给了弱值/候选：模型答了就听模型（候选轴只认候选里的答案），没答就先用标题的弱值。
 *  - 人工改过的（manual）和导入的看图结果（imported）不动。
 * recheck 是复核轮的结果：只覆盖它给了值的轴，并把这些轴从 review 里拿掉。返回存进数据库的 tags 对象。
 */
export function mergeTags(text, vision = null, previous = {}, recheck = null, tx) {
  const t = txOf(tx);
  const out = { axes: { ...(previous.axes || {}) }, rulers: { ...(previous.rulers || {}) }, extra: { ...(previous.extra || {}) } };
  let review = vision ? [] : [...(previous.review || [])];
  for (const id of t.axisList) {
    const ax = t.axes[id];
    const te = textEntry(text, id);
    const ve = vision?.all?.[id] || vision?.axes?.[id] || (vision?.[ax.group]?.[id] ? { value: vision[ax.group][id], conf: 0.8, source: 'vision' } : null);
    const prev = ax.group === 'axes' ? out.axes[id] : (out[ax.group][id] ? { value: out[ax.group][id], source: 'vision' } : null);
    if (MANUAL_SOURCES.includes(prev?.source)) continue;
    let next = null;
    if (te?.source === 'default') next = ve || (SEEN_SOURCES.includes(prev?.source) ? prev : te);
    else if (textSettled(te)) {
      if (ve && ve.value === te.value) next = { value: te.value, conf: 0.95, source: 'both', ...(te.hit ? { hit: te.hit } : {}) };
      else if (!ve) next = prev?.value === te.value && SEEN_SOURCES.includes(prev.source) ? prev : { ...te, ...(prev?.value && prev.value !== te.value && SEEN_SOURCES.includes(prev.source) ? { alt: prev.value } : {}) };
      else if (ax.prefer === 'vision') { next = { ...ve, alt: te.value }; review.push(id); }
      else { next = { ...te, alt: ve.value }; review.push(id); }
    } else if (ve) {
      const cands = te?.candidates || null;
      if (cands && !cands.includes(ve.value)) { next = { ...te, alt: ve.value }; review.push(id); }
      else next = te?.value === ve.value ? { value: ve.value, conf: 0.9, source: 'both' } : ve;
    } else if (te) next = SEEN_SOURCES.includes(prev?.source) ? prev : te;
    else next = prev;
    if (!next?.value) continue;
    if (ax.group === 'axes') out.axes[id] = next; else out[ax.group][id] = next.value;
  }
  if (recheck) {
    for (const [id, r] of Object.entries(recheck.all || recheck.axes || {})) {
      const ax = t.axes[id];
      if (!ax) continue;
      const unsure = (recheck.unsure || []).includes(id);
      const before = ax.group === 'axes' ? out.axes[id] : null;
      const value = plain(r);
      // 标题给了候选的轴，复核答案也只认候选里的（接口不支持 json_schema 时模型可能答到候选外）
      const cands = textEntry(text, id)?.candidates;
      if (cands && !cands.includes(value)) continue;
      if (ax.group === 'axes') out.axes[id] = { value, conf: unsure ? 0.6 : 0.9, source: 'recheck', ...(before && before.value !== value ? { alt: before.value } : {}) };
      else out[ax.group][id] = value;
      if (!unsure) review = review.filter((a) => a !== id);
    }
  }
  const unsure = vision ? (vision.unsure || []).filter((id) => out.axes[id]?.source === 'vision') : (previous.unsure || []);
  const textDec = text?.decorations || [];
  const seenDec = vision?.decorations?.length ? vision.decorations : (previous.decorations || []);
  return {
    taxonomy: t.id,
    axes: out.axes,
    rulers: out.rulers,
    extra: out.extra,
    decorations: [...new Set([...textDec, ...seenDec])].slice(0, 12),
    sellingPoint3s: vision?.sellingPoint3s ?? previous.sellingPoint3s ?? null,
    signatureWords: text?.signatureWords || previous.signatureWords || [],
    negativeWords: text?.negativeWords || previous.negativeWords || [],
    review: [...new Set(review)],
    unsure: recheck ? unsure.filter((a) => !(recheck.all || recheck.axes || {})[a]) : unsure,
    vision: Boolean(vision) || Boolean(previous.vision),
    ...(recheck || previous.rechecked ? { rechecked: true } : {}),
  };
}

/**
 * 第一轮看完后要不要复核、复核哪些轴：核心轴上有争议（review），或模型自己拿不准的核心轴 ≥2 个。
 * 返回 [{ key, axis, note }]，没有就是空数组。
 */
export function recheckPlan(tags = {}, tx) {
  const t = txOf(tx);
  if (tags.rechecked) return [];
  const disputed = (tags.review || []).filter((a) => t.core.includes(a));
  const unsure = (tags.unsure || []).filter((a) => t.core.includes(a) && !disputed.includes(a));
  if (!disputed.length && unsure.length < 2) return [];
  return [...disputed, ...unsure].map((axis) => {
    const a = tags.axes?.[axis] || {};
    const note = disputed.includes(axis) ? `标题说 ${a.source === 'vision' ? a.alt : a.value}，图上看着像 ${a.source === 'vision' ? a.value : a.alt}` : `初判 ${a.value || '无'}，拿不准`;
    return { key: t.keyOf[axis], axis, note };
  }).filter((p) => p.key);
}

/** 扁平取值：tags → { axis: value }。 */
export function flatAxes(tags = {}) {
  return Object.fromEntries(Object.entries(tags.axes || {}).map(([k, v]) => [k, v?.value ?? v]).filter(([, v]) => v));
}

/** 哪些款要看图：还没看过图的都要（风格尺子、3 秒卖点只能看图得到）；force 时全部重看。 */
export function needsVision(tags = {}, { force = false } = {}) {
  return force || !tags.vision;
}

/**
 * 品牌商品的自适应抽样：每个品牌按顺序看图，每看 every 款比一次核心轴的分布，
 * 和上一个检查点相比各轴分布变化（总变差距离）都小于 threshold，且至少看了 min 款，就认为分布稳定、这个品牌不再看。
 */
export function createConvergence({ axes = CORE_AXES, min = 24, every = 8, threshold = 0.08 } = {}) {
  const groups = new Map();
  const dist = (counts, n) => Object.fromEntries([...counts].map(([v, c]) => [v, c / n]));
  const tv = (p, q) => { const keys = new Set([...Object.keys(p), ...Object.keys(q)]); let s = 0; for (const k of keys) s += Math.abs((p[k] || 0) - (q[k] || 0)); return s / 2; };
  return {
    add(group, tags) {
      const g = groups.get(group) || { n: 0, counts: Object.fromEntries(axes.map((a) => [a, new Map()])), snapshot: null, converged: false, shift: null };
      groups.set(group, g);
      if (g.converged) return true;
      g.n += 1;
      for (const a of axes) { const v = tags?.axes?.[a]?.value || '（空）'; g.counts[a].set(v, (g.counts[a].get(v) || 0) + 1); }
      if (g.n % every === 0) {
        const now = Object.fromEntries(axes.map((a) => [a, dist(g.counts[a], g.n)]));
        if (g.snapshot) {
          g.shift = Math.max(...axes.map((a) => tv(now[a], g.snapshot[a])));
          if (g.n >= min && g.shift < threshold) g.converged = true;
        }
        g.snapshot = now;
      }
      return g.converged;
    },
    converged: (group) => Boolean(groups.get(group)?.converged),
    info: (group) => { const g = groups.get(group); return g ? { n: g.n, converged: g.converged, shift: g.shift == null ? null : Math.round(g.shift * 1000) / 1000 } : { n: 0, converged: false, shift: null }; },
  };
}

/** 按组轮流排队（品牌 A 第 1 款、品牌 B 第 1 款……），组内保持原顺序。 */
export function interleave(items, groupOf) {
  const queues = new Map();
  for (const item of items) { const g = groupOf(item); if (!queues.has(g)) queues.set(g, []); queues.get(g).push(item); }
  const out = [];
  for (let i = 0; out.length < items.length; i++) for (const q of queues.values()) if (i < q.length) out.push(q[i]);
  return out;
}

/** 花费预估（云端按 token 计费）：v3 每款输出约 80 token、输入约 1100（系统提示词可缓存）+ 图。 */
export function estimateVisionCost(count, { imagesPerItem = 1, tokensPerImage = 600, promptTokens = 1100, outputTokens = 80, priceIn = 0.8, priceOut = 8 } = {}) {
  const input = count * (promptTokens + imagesPerItem * tokensPerImage);
  const output = count * outputTokens;
  return { items: count, inputTokens: input, outputTokens: output, yuan: Math.round(((input * priceIn + output * priceOut) / 1e6) * 100) / 100 };
}

/** 时间预估（本地模型不花钱，看的是时间）：secondsPerItem 用上次实测的单款耗时，并发按实际能同时跑几路算。 */
export function estimateVisionMinutes(count, { secondsPerItem = 6, concurrency = 1, speedup = null } = {}) {
  // 本地模型多路并发时总吞吐不是线性增长，按 1 + 0.6×(路数−1) 估
  const factor = speedup ?? (1 + 0.6 * (Math.max(1, concurrency) - 1));
  return Math.max(0, Math.round(((count * secondsPerItem) / factor / 60) * 10) / 10);
}
