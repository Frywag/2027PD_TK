// 步骤 4：把 top1000 通过 8 轮漏斗完成筛选。
// 轮次按 BuddyLove 实跑（平替选品_漏斗筛选与打样名单_BuddyLove_2026-11-21）+ 选品漏斗规则与工作流_完整版.xlsx 的阈值：
//  1 打标可行性  2 语言匹配  3 否决（基础门槛 + 当季 + 看图）  4 平替成立度  5 需求证据
//  6 能拍出来（TikTok 适配）  7 综合分档  8 供应链审查
// 每轮只给 强/中/弱 或 通过/出局，不算加权总分；某一轮出局后不再往下看。
// 自动判断能做的先做；需要人看的（平替成立度、能拍出来、供应链）给出建议，人工可以逐项改。
import { flatAxes } from './tagging.mjs';
import { TIER } from './matching.mjs';

export const DEFAULT_PARAMS = {
  priceMin: 25, priceMax: 50,           // 基础门槛：价格带 $25–50
  priceGapStrong: 5, priceGap: 3,       // 价差 ≥3 倍
  creatorsMin: 3, creatorsStrong: 10,   // 带货达人 ≥3
  listedDaysMin: 90,                    // 上架 ≥90 天
  springMonths: [2, 3, 4, 5],           // 春季（2–5 月）
  springMin: 300, springWeak: 76,       // 2–5 月 ≥300 件为强；个位数到七十几件出局
  badShareMax: 0.4,                     // 尺码/胸身差评占比 ≥40% 出局
  newProductGmv: 500, newProductDays: 90,
  vetoHolidays: true, targetSeason: '春夏',
  lateListingCutoff: '',                // 例如 2026-05-01：2–5 月 0 销量且在此之后上架 → 上架晚
  twoMediumToPool: false,               // 两个“中”是否回池（xlsx 写法）；BuddyLove 实跑时没有回池
  vetoWords: ['bodycon', 'corset', 'shapewear', 'costume', 'cosplay', 'sheath'],
};

export const FUNNEL_CORE = ['length', 'dress_shape', 'texture', 'motif', 'sleeve_length'];
/** 一个品类标签库在漏斗第 1 轮看哪些核心轴。 */
export const funnelCoreOf = (tx) => (tx?.funnel?.core?.length ? tx.funnel.core : (tx?.core?.length ? tx.core : FUNNEL_CORE));

export const ROUNDS = [
  { key: 'taggable', no: 1, name: '打标可行性', mode: 'auto' },
  { key: 'language', no: 2, name: '语言匹配', mode: 'auto' },
  { key: 'veto', no: 3, name: '否决', mode: 'auto' },
  { key: 'dupe', no: 4, name: '平替成立度', mode: 'mixed', checks: ['价差', '设计驱动', '品牌端验证', '能改更好'] },
  { key: 'demand', no: 5, name: '需求证据', mode: 'auto', checks: ['季节', '成交结构', '持续性'] },
  { key: 'shootable', no: 6, name: '能拍出来', mode: 'mixed', checks: ['3秒卖点', '场合明确', '反差动态', '不同身材'] },
  { key: 'grade', no: 7, name: '综合分档', mode: 'auto' },
  { key: 'supply', no: 8, name: '供应链审查', mode: 'manual', checks: ['成本', '工艺难度', '特殊面料', '上身效果'] },
];
export const DESTINATIONS = ['出局', '观察池', '稳妥款', '可做款', '待供应链审查', '保留', '淘汰'];
// 矩阵版（规则 v1.2）：前两轮换成“矩阵名单”（配额后的正式位 / 探索位）和“品牌语言”（lang_k，只记录不淘汰）；
// 第 3 轮只留当季判定（价格带、品类、贴身词、尺码已经在硬门砍过）；第 4–8 轮 = 平替 / 需求 / 能拍 / 分档 / 供应链，不变。
// 结果存在 funnel 表 brand_id = 'matrix' 下。
export const MATRIX_BRAND = 'matrix';
export const MATRIX_ROUNDS = [
  { key: 'candidate', no: 1, name: '矩阵名单', mode: 'auto' },
  { key: 'language', no: 2, name: '品牌语言（只记录）', mode: 'auto' },
  { key: 'veto', no: 3, name: '当季判定', mode: 'auto' },
  ...ROUNDS.slice(3),
];
const LANE_NAMES = { durable: '持久款', momentum: '冲量新品', unknown: '上架时间缺失', stale: '老款·已不卖', faded: '新品·没起量' };

const HOLIDAY = /christmas|xmas|thanksgiving|holiday party|new year|\bnye\b|halloween|valentine/i;
const strongest = (grades) => (grades.includes('弱') ? '弱' : grades.every((g) => g === '强') ? '强' : '中');
const daysSince = (iso, now) => {
  if (!iso) return null;
  const t = /^\d{9,10}$/.test(String(iso)) ? Number(iso) * 1000 : Date.parse(iso);
  return Number.isFinite(t) ? Math.floor((now - t) / 86_400_000) : null;
};

/**
 * 2–5 月销量：取月销数据里最近一年的这几个月。monthly = { 'YYYY-MM': n }。
 * 没有数据的月份按 0 计并列在 missing 里（例如详情页逐日销量从 3 月 1 日开始，就没有 2 月）；
 * 缺第一个月时，“走高”改成拿有数据的第一个月和后面几个月比。
 */
export function springSales(monthly = {}, months = DEFAULT_PARAMS.springMonths) {
  const keys = Object.keys(monthly || {}).filter((k) => /^\d{4}-\d{2}$/.test(k)).sort();
  if (!keys.length) return null;
  const years = [...new Set(keys.filter((k) => months.includes(Number(k.slice(5)))).map((k) => k.slice(0, 4)))].sort();
  const year = years.at(-1);
  if (!year) return null;
  const key = (m) => `${year}-${String(m).padStart(2, '0')}`;
  const by = Object.fromEntries(months.map((m) => [m, Number(monthly[key(m)]) || 0]));
  const total = Object.values(by).reduce((a, b) => a + b, 0);
  const missing = months.filter((m) => monthly[key(m)] == null);
  const present = months.filter((m) => !missing.includes(m));
  const [first, ...rest] = missing.includes(months[0]) ? present : months;
  const later = rest.map((m) => by[m]);
  const rising = later.length ? later.reduce((a, b) => a + b, 0) / later.length > by[first] : false;
  const out = { year, byMonth: by, total, rising };
  if (missing.length) { out.missing = missing; out.firstMonth = first ?? null; }
  return out;
}

function applyManual(round, auto, manual = {}) {
  const m = manual[round.key];
  if (!m) return auto;
  const checks = { ...(auto.checks || {}), ...(m.checks || {}) };
  const out = { ...auto, checks, manual: true, note: m.note || '', by: m.by || '', at: m.at || '' };
  if (round.checks && m.checks) {
    const grades = round.checks.map((c) => checks[c]?.grade || checks[c] || '中');
    // 平替成立度、能拍出来：有弱 → 弱；≥3 项强 → 强；其余 → 中。需求证据：全强才强。
    const grade = ['dupe', 'shootable'].includes(round.key)
      ? (grades.includes('弱') ? '弱' : grades.filter((g) => g === '强').length >= 3 ? '强' : '中')
      : strongest(grades);
    out.grade = grade;
    out.result = grade === '弱' ? (round.key === 'demand' ? 'pool' : 'fail') : 'pass';
  }
  if (m.result) out.result = m.result;
  if (m.grade) out.grade = m.grade;
  if (out.result === 'fail' && m.note) out.reason = m.note;
  return out;
}

const grade3 = (value, strong, medium) => (value >= strong ? '强' : value >= medium ? '中' : '弱');

/**
 * 对一个商品跑漏斗。
 * input: { product, tags, grid, match: {score, tier, signature, hits, sub}, brand: {name, medianPrice}, manual, monthly, reviews }
 */
export function evaluateProduct(input, params = {}, { now = Date.now() } = {}) {
  const p = { ...DEFAULT_PARAMS, ...params };
  const { product = {}, tags = {}, grid = {}, match = {}, brand = {}, manual = {}, coreAxes = FUNNEL_CORE } = input;
  const flat = flatAxes(tags);
  const title = String(product.title || '');
  const price = Number(product.price) || 0;
  const rounds = [];
  const push = (round, auto) => { const r = applyManual(round, { key: round.key, no: round.no, name: round.name, ...auto }, manual); rounds.push(r); return r; };
  const mx = input.matrix || null;
  const [R1, R2, R3, R4, R5, R6, R7, R8] = mx ? MATRIX_ROUNDS : ROUNDS;
  let r;

  if (mx) {
    // 1 矩阵名单：正式位 / 探索位、上架时间那条路、格内排名；人工放行的非名单款也从这里往下走
    const released = mx.status !== 'candidate';
    r = push(R1, { result: 'pass', reason: mx.fallback ? mx.reason : released ? `人工放行（矩阵里：${mx.reason || mx.status}）` : `${mx.quota === '探索' ? '探索位' : '正式位'} · ${LANE_NAMES[mx.lane] || mx.lane || ''} · ${String(mx.cell3 || '').replaceAll('|', ' · ')} · ${mx.pickNote || ''}` });
    // 人工把名单里的款剔掉（第 1 轮改成出局/观察池）
    if (r.result !== 'pass') return finish(rounds, r.result === 'pool' ? '观察池' : '出局', r.reason || '人工剔除');
    // 2 品牌语言：lang_k 只记录，不淘汰——探索位的新品没有语言照样往下走
    const best = mx.lang?.best;
    const k = mx.langK ?? (mx.lang?.k || 0);
    const ref = mx.styleRef?.best;
    r = push(R2, { result: 'pass', grade: k >= 2 ? '强' : k === 1 ? '中' : '', reason: best ? `lang_k ${k}：最像 ${best.name} ${best.tier}（${best.score}，判别元素 ${best.elements?.length ?? 0} 个）` : ref ? `lang_k 0；款式像 ${ref.name}（低价品牌，不计 lang_k）` : mx.unknown ? '核心轴不到 3 个，没法比对（LANG_UNKNOWN）' : 'lang_k 0：没有中高价品牌语言' });
  } else {
  // 1 打标可行性
  // 核心轴由品类标签库决定（库里 funnel.core，没写就用库的核心轴）；连衣裙是 裙长/裙型/面料/图案/袖长，至少打出 3 个
  const coreKnown = coreAxes.filter((a) => flat[a]).length;
  const coreNeed = Math.min(3, coreAxes.length);
  // 已经看图打过标的（视觉模型或导入的看图结果）不要求库里还有主图链接
  const seenImage = tags.vision || Object.values(tags.axes || {}).some((a) => ['vision', 'both', 'imported', 'manual'].includes(a?.source));
  r = push(R1, !product.cover_url && !(product.images || []).length && !seenImage
    ? { result: 'fail', reason: '没有主图' }
    : coreKnown < coreNeed ? { result: 'fail', reason: `打标不全（核心轴只打出 ${coreKnown} 个），先补打标` } : { result: 'pass', reason: `核心轴 ${coreKnown}/${coreAxes.length}` });
  if (r.result !== 'pass') return finish(rounds, '出局', r.reason);

  // 2 语言匹配
  const tier = match.tier || '';
  r = push(R2, tier === TIER.A || tier === TIER.B
    ? { result: 'pass', grade: tier === TIER.A ? '强' : '中', reason: `${tier}（${match.score}）` }
    : tier === TIER.C ? { result: 'pool', reason: `C 弱相关（${match.score}），进观察池` }
      : { result: 'fail', reason: match.negative ? '硬反信号（非连衣裙/运动/针织开衫等）' : `未命中${brand.name || '品牌'}设计语言（${match.score ?? '未打分'}）` });
  if (r.result === 'pool') return finish(rounds, '观察池', r.reason);
  if (r.result !== 'pass') return finish(rounds, '出局', r.reason);
  }

  // 3 否决（矩阵式：只剩当季判定；价格带、紧身词、范围外在 N08 硬门槛已经切过）
  const vetoes = [];
  if (!mx) {
    if (p.priceMin && price && price < p.priceMin) vetoes.push(`价格 $${price} 低于 $${p.priceMin}`);
    if (p.priceMax && price && price > p.priceMax) vetoes.push(`价格 $${price} 高于 $${p.priceMax}`);
    const banned = (p.vetoWords || []).filter((w) => title.toLowerCase().includes(w));
    if (banned.length) vetoes.push(`标题含 ${banned.join('/')}（紧身/修身/戏服类）`);
    for (const reason of grid.outOfScope || []) vetoes.push(reason);
  }
  if (p.vetoHolidays && HOLIDAY.test(title)) vetoes.push('节日款（圣诞/感恩节/跨年/万圣/情人节）');
  const timeTags = grid.timeTags || [];
  if (p.targetSeason === '春夏' && timeTags.includes('秋冬') && !timeTags.includes('春夏')) vetoes.push('只写了秋冬');
  if (p.targetSeason === '春夏' && tags.extra?.season === '秋冬') vetoes.push('看图是秋冬款');
  const spring = springSales(input.monthly, p.springMonths);
  const listedDays = daysSince(product.listed_at, now);
  if (spring && spring.total === 0 && p.lateListingCutoff && product.listed_at && Date.parse(product.listed_at) >= Date.parse(p.lateListingCutoff)) vetoes.push('上架晚（2–5 月无销量）');
  if (spring && spring.total === 0 && listedDays != null && listedDays > 220) vetoes.push('季节不对（上架超过 220 天，2–5 月无销量）');
  if (tags.sellingPoint3s === false) vetoes.push('看图：3 秒内看不出卖点');
  else if (flat.motif === '纯色' && !match.signature?.yes && ['哑光平纹', '针织弹力'].includes(flat.texture)) vetoes.push('拍不出来（纯色哑光，没有签名细节）');
  r = push(R3, vetoes.length ? { result: 'fail', reason: vetoes.join('；'), checks: { vetoes } } : { result: 'pass', reason: '无否决项' });
  if (r.result !== 'pass') return finish(rounds, '出局', r.reason);

  // 4 平替成立度
  const gap = brand.medianPrice && price ? brand.medianPrice / price : null;
  const reviews = input.reviews || {};
  const badShare = reviews.total ? (Number(reviews.bad) || 0) / reviews.total : null;
  const dupeChecks = {
    价差: { grade: gap == null ? '中' : grade3(gap, p.priceGapStrong, p.priceGap), detail: gap == null ? '缺品牌中位价或商品价' : `${brand.name || '品牌'} 中位 $${brand.medianPrice} ÷ $${price} = ${gap.toFixed(1)} 倍` },
    设计驱动: { grade: match.signature?.yes ? ((match.sub?.motif ?? 0) >= 0.9 || (match.sub?.texture ?? 0) >= 0.9 ? '强' : '中') : '弱', detail: match.signature?.yes ? `签名：${[...(match.signature.words || [])].join('/') || '图案/面料命中'}` : '没有可识别的签名元素' },
    品牌端验证: { grade: grade3((match.hits || []).length, 3, 2), detail: `命中品牌常用元素 ${(match.hits || []).length} 个：${(match.hits || []).join('、') || '无'}` },
    // badExact=false：评论首页（低星优先，50 条）全是 1–2 星，差评数只是下限
    能改更好: { grade: badShare == null ? '中' : badShare >= p.badShareMax ? '弱' : (reviews.painTags || []).length ? '强' : '中', detail: badShare == null ? '没有评论数据' : `差评占比 ${reviews.badExact === false ? '≥' : ''}${(badShare * 100).toFixed(0)}%${reviews.badExact === false ? '（评论首页 50 条全是 1–2 星，实际只会更多，这是下限）' : ''}${(reviews.painTags || []).length ? `，痛点 ${reviews.painTags.join('/')}（打样可改）` : ''}` },
  };
  const dupeGrades = R4.checks.map((c) => dupeChecks[c].grade);
  const dupeStrong = dupeGrades.filter((g) => g === '强').length;
  const dupeGrade = dupeGrades.includes('弱') ? '弱' : dupeStrong >= 3 ? '强' : '中';
  r = push(R4, { result: dupeGrade === '弱' ? 'fail' : 'pass', grade: dupeGrade, checks: dupeChecks, reason: dupeGrade === '弱' ? `平替不成立：${R4.checks.filter((c) => dupeChecks[c].grade === '弱').map((c) => `${c}（${dupeChecks[c].detail}）`).join('；')}` : `${dupeStrong} 项强` });
  if (r.result !== 'pass') return finish(rounds, '出局', r.reason);

  // 5 需求证据
  const creators = Number(product.creators) || 0;
  // Echotik 官方导出只有近 7 天销量：没有 30 天的按 7 天 × 30/7 折算
  const est30 = product.sales_30d == null && product.sales_7d != null;
  const sales30 = est30 ? Math.round((Number(product.sales_7d) * 30) / 7) : Number(product.sales_30d) || 0;
  const s30 = `近 30 天 ${sales30} 件${est30 ? '（近 7 天折算）' : ''}`;
  const gmv30 = Number(product.gmv_30d) || 0;
  const gmvTotal = Number(product.gmv_total) || 0;
  const seasonCheck = spring
    ? { grade: spring.total >= p.springMin && spring.rising ? '强' : spring.total > p.springWeak ? '中' : '弱', detail: `${spring.year} 年 2–5 月 ${spring.total} 件（${Object.values(spring.byMonth).join('/')}）${spring.rising ? (spring.missing?.includes(p.springMonths[0]) ? `，${spring.firstMonth} 月之后走高` : '，3–5 月高于 2 月') : ''}${spring.missing?.length ? `；缺 ${spring.missing.join('、')} 月数据（按 0 计）` : ''}` }
    : { grade: sales30 >= p.springMin ? '强' : sales30 > p.springWeak ? '中' : '弱', detail: `缺月销数据，按${s30}判断` };
  const newProduct = listedDays != null && listedDays <= p.newProductDays && gmv30 >= p.newProductGmv && gmvTotal && gmv30 / gmvTotal >= 0.5;
  const demandChecks = {
    季节: seasonCheck,
    成交结构: { grade: creators >= p.creatorsStrong ? '强' : creators >= p.creatorsMin ? '中' : '弱', detail: `带货达人 ${creators}` },
    持续性: listedDays == null
      ? { grade: sales30 > 0 ? '中' : '弱', detail: '缺上架时间' }
      : { grade: listedDays >= p.listedDaysMin && sales30 > 0 ? '强' : newProduct ? '中' : '弱', detail: `上架 ${listedDays} 天，${s30}${newProduct ? '（新品起量通道）' : ''}` },
  };
  const demandGrade = strongest(R5.checks.map((c) => demandChecks[c].grade));
  r = push(R5, { result: demandGrade === '弱' ? 'pool' : 'pass', grade: demandGrade, checks: demandChecks, reason: demandGrade === '弱' ? `需求证据弱：${R5.checks.filter((c) => demandChecks[c].grade === '弱').map((c) => `${c}（${demandChecks[c].detail}）`).join('；')}` : '需求证据成立' });
  if (r.result === 'pool') return finish(rounds, '观察池', r.reason);

  // 6 能拍出来
  const motion = flat.dress_shape === '收腰扩摆' || ['飞飞袖', '蓬起袖'].includes(flat.sleeve_shape) || (tags.decorations || []).some((d) => ['tiered', 'ruffle', 'fringe'].includes(d)) || ['亮片闪光', '轻薄透视'].includes(flat.texture);
  const shootChecks = {
    '3秒卖点': { grade: tags.sellingPoint3s === true || match.signature?.yes ? '强' : '中', detail: tags.sellingPoint3s === true ? '看图确认' : match.signature?.yes ? '有签名元素' : '待人工看图' },
    场合明确: { grade: grid.sceneDefaulted ? '中' : '强', detail: grid.sceneDefaulted ? '标题没写场合（默认休闲·城市）' : `${grid.scene}` },
    反差动态: { grade: motion ? '强' : '中', detail: motion ? '裙摆/袖型/面料有动态' : '动态感一般' },
    不同身材: { grade: grid.attrs?.合身度 === '贴身' ? '弱' : '强', detail: grid.attrs?.合身度 === '贴身' ? '贴身款，对身材挑剔' : '版型宽容' },
  };
  const shootStrong = R6.checks.filter((c) => shootChecks[c].grade === '强').length;
  const shootGrade = R6.checks.some((c) => shootChecks[c].grade === '弱') ? '弱' : shootStrong >= 3 ? '强' : '中';
  // ≥3 项强算强；有弱项出局；其余记“中”并提示人工看图确认（自动判断偏保守，不直接淘汰）
  r = push(R6, { result: shootGrade === '弱' ? 'fail' : 'pass', grade: shootGrade, needsReview: shootGrade === '中', checks: shootChecks, reason: `${shootStrong}/4 项强${shootGrade === '中' ? '，建议人工看图确认' : ''}` });
  if (r.result !== 'pass') return finish(rounds, '出局', `拍不出来：${r.reason}`);

  // 7 综合分档
  const grades = [rounds.find((x) => x.key === 'dupe')?.grade, rounds.find((x) => x.key === 'demand')?.grade, rounds.find((x) => x.key === 'shootable')?.grade];
  const mediums = grades.filter((g) => g === '中').length;
  let destination = mediums === 0 ? '稳妥款' : '可做款';
  if (p.twoMediumToPool && mediums >= 2) destination = '观察池';
  r = push(R7, { result: destination === '观察池' ? 'pool' : 'pass', grade: destination, reason: `平替${grades[0]} · 需求${grades[1]} · 能拍${grades[2]}` });
  if (r.result === 'pool') return finish(rounds, '观察池', '两项为中，回池');

  // 8 供应链审查（人工）：四项都填才有结论；任一不通过 → 淘汰
  const supply = manual.supply?.checks || {};
  const filled = R8.checks.filter((c) => supply[c]);
  const failed = R8.checks.filter((c) => supply[c] === '不通过');
  const supplyRound = { key: R8.key, no: R8.no, name: R8.name, checks: supply, note: manual.supply?.note || '' };
  if (filled.length < R8.checks.length) { rounds.push({ ...supplyRound, result: 'pending', reason: `待供应链审查（${filled.length}/4）` }); return finish(rounds, '待供应链审查', `${destination}，待供应链审查`, destination); }
  if (failed.length) { rounds.push({ ...supplyRound, result: 'fail', reason: `不通过：${failed.join('、')}` }); return finish(rounds, '淘汰', `供应链不通过：${failed.join('、')}`, destination); }
  rounds.push({ ...supplyRound, result: 'pass', reason: '四项通过' });
  return finish(rounds, '保留', `${destination}，供应链通过`, destination);
}

function finish(rounds, destination, reason, grade = '') {
  const last = rounds.at(-1);
  return { rounds, reached: last?.no || 0, destination, reason, grade: grade || (['稳妥款', '可做款'].includes(destination) ? destination : ''), stoppedAt: last?.name || '' };
}

/** 漏斗每一轮进、出、剩多少（给页面画漏斗条）。 */
export function funnelSummary(results = [], rounds = ROUNDS) {
  const rows = rounds.map((round) => ({ no: round.no, key: round.key, name: round.name, entered: 0, passed: 0, failed: 0, pooled: 0, pending: 0 }));
  for (const res of results) {
    for (const r of res.rounds || []) {
      const row = rows.find((x) => x.key === r.key);
      if (!row) continue;
      row.entered += 1;
      if (r.result === 'pass') row.passed += 1;
      else if (r.result === 'fail') row.failed += 1;
      else if (r.result === 'pool') row.pooled += 1;
      else row.pending += 1;
    }
  }
  const destinations = {};
  for (const res of results) destinations[res.destination] = (destinations[res.destination] || 0) + 1;
  return { rounds: rows, destinations, total: results.length };
}
