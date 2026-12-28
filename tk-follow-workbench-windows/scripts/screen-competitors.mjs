// 离线竞品初筛：只读JSON/SQLite，不联网，不更新数据库，不推断未知运费。
// 用法：node scripts/screen-competitors.mjs --input <推荐JSON> --db <数据库> --styles QYFTK109,QYFTK110 --out <新结果JSON>
// 无数据库时，输入各组需带 target:{id,title,tags}。
// 审核证据：row.review={comparability:'confirmed',priceVerified:true,shippingVerified:true,
//   skuVerified:true,materialVerified:true,salesVerified:true,checkedAt:<ISO日期>,reviewedBy:<审核人>,evidence:<来源说明>}。
// price为对应规格美元价，shipping为美元运费（已核实包邮才填0），sales30d为30天销量。
import { readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseNumber } from '../src/domain/products.mjs';

export function titleFeatures(title = '', tags = {}) {
  const text = String(title).toLowerCase().replace(/[‐‑–—]/g, '-');
  const axes = tags.axes || {};
  const axis = (key) => axes[key]?.value || (typeof axes[key] === 'string' ? axes[key] : '');
  const select = (rules) => {
    const hits = rules.filter(([, re]) => re.test(text)).map(([value]) => value);
    return hits.length === 1 ? hits[0] : null;
  };
  const sleeve = select([
    ['sleeveless', /\bsleeveless\b|\bcami\b|\bspaghetti straps?\b|\bstrapless\b|无袖|细吊带/],
    ['long', /\blong[- ]sleeve[sd]?\b|长袖/],
    ['short', /\bshort[- ]sleeve[sd]?\b|短袖/],
  ]);
  const length = select([
    ['maxi', /\bmaxi\b|\bankle[- ]length\b|\blong (?:(?:summer|sun|flowy) )*dress(?:es)?\b|及踝|拖地/],
    ['mini', /\bmini\b|\bshort dress(?:es)?\b|迷你|短裙/],
    ['midi', /\bmidi\b|中长裙|及膝/],
  ]);
  const fit = select([
    ['bodycon', /\bbodycon\b|\bfitted dress\b|\bslim[- ]fit\b|紧身|贴身/],
    ['relaxed', /\ba[- ]line\b|\bflowy\b|\bloose\b|\brelaxed\b|宽松|扩摆/],
  ]);
  const winter = /\bwinter\b|秋冬/.test(text);
  const summer = /\bsummer\b|\bsundress\b|夏季|太阳裙/.test(text);
  const dress = /\bdress(?:es)?\b|\bgown\b|连衣裙|礼服/.test(text);
  const category = /\bjumpsuit\b|\bromper\b|\bbikini\b|\bswimsuit\b|连体裤|比基尼/.test(text) ? 'other' : dress ? 'dress' : null;
  return {
    category, sleeve: sleeve || ({ 无袖: 'sleeveless', 长袖: 'long', 短袖: 'short' }[axis('sleeve_length')] || null),
    length: length || ({ 及踝: 'maxi', 拖地: 'maxi', 大腿中: 'mini', 及膝: 'midi', 中长: 'midi' }[axis('length')] || null),
    fit: fit || ({ 收腰扩摆: 'relaxed', 贴身包住: 'bodycon' }[axis('dress_shape')] || null),
    season: winter !== summer ? (winter ? 'winter' : 'summer') : null,
    motif: select([['solid', /\bsolid\b|\bplain\b|纯色/], ['print', /\bfloral\b|\bleopard\b|\bbutterfly\b|\bprint\b|\bplaid\b|碎花|印花|豹纹/]]),
  };
}

export function displayedUsdPrice(row) {
  if (typeof row.price === 'number' && Number.isFinite(row.price) && row.price > 0) return { min: row.price, max: row.price, basis: 'explicit_sku_price' };
  const firstLine = String(row.priceText || '').split(/\r?\n/)[0].trim();
  const m = firstLine.match(/^(?:US\$|\$|USD\s*)([\d,]+(?:\.\d+)?)(?:\s*[-–~至]\s*\$?([\d,]+(?:\.\d+)?))?$/i);
  if (!m) return { min: null, max: null, basis: 'unknown' };
  const a = Number(m[1].replace(/,/g, '')), b = m[2] ? Number(m[2].replace(/,/g, '')) : a;
  return a > 0 && b >= a ? { min: a, max: b, basis: 'displayed_range' } : { min: null, max: null, basis: 'unknown' };
}

export function screenGroup(group, target, { now = new Date(), maxEvidenceAgeDays = 30 } = {}) {
  if (!target?.id || !target?.title) throw new Error(`${group.styleCode || '目标款'} 缺少目标ID或原始标题，禁止无目标筛选`);
  const feature = titleFeatures(target.title, target.tags);
  const seen = new Map();
  const rows = (group.rows || []).map((row, index) => {
    const f = titleFeatures(row.title);
    const reasons = [], warnings = [], missing = [];
    if (!row.id || !row.title) reasons.push('缺少商品ID或标题，无法核验身份');
    if (String(row.id) === String(target.id)) reasons.push('与目标商品相同，排除自身');
    const duplicateKey = row.familyId ? `family:${row.familyId}` : row.id ? `id:${row.id}` : '';
    if (duplicateKey && seen.has(duplicateKey)) reasons.push(`重复商品/已确认同款家族，保留首次记录 #${seen.get(duplicateKey)}`);
    else if (duplicateKey) seen.set(duplicateKey, index + 1);
    if (feature.category === 'dress' && f.category === 'other') reasons.push('明确不是同类连衣裙');
    if (feature.sleeve && f.sleeve && feature.sleeve !== f.sleeve) reasons.push(`袖型不匹配：目标${feature.sleeve}，推荐${f.sleeve}`);
    if (feature.length && f.length && feature.length !== f.length) reasons.push(`裙长不匹配：目标${feature.length}，推荐${f.length}`);
    if (feature.fit && f.fit && feature.fit !== f.fit) reasons.push(`版型不匹配或标题冲突：目标${feature.fit}，推荐${f.fit}`);
    if (feature.season && f.season && feature.season !== f.season) reasons.push(`季节不匹配：目标${feature.season}，推荐${f.season}`);
    if (feature.motif && f.motif && feature.motif !== f.motif) warnings.push('图案卖点不同，仅作进一步核验候选');
    for (const k of ['category', 'sleeve', 'length', 'fit']) if (!feature[k] || !f[k]) missing.push(`目标或推荐缺少明确${k}证据`);
    if (!row.url || !/^https?:\/\//i.test(row.url)) missing.push('推荐商品来源链接');
    const price = displayedUsdPrice(row);
    if (price.min == null) missing.push('有效美元价格');
    if (price.min !== price.max) missing.push('价格区间对应的具体SKU价格');
    const shipping = typeof row.shipping === 'number' && Number.isFinite(row.shipping) && row.shipping >= 0 ? row.shipping : null;
    if (shipping == null) missing.push('已核实运费（未知不能当0）');
    const sales30d = row.sales30d != null ? parseNumber(row.sales30d) : row.sales30dText != null ? parseNumber(row.sales30dText) : null;
    if (sales30d == null || sales30d < 0) missing.push('同口径30天销量（不采用累计销量替代）');
    if (sales30d === 0) missing.push('近30天动销证据');
    const review = row.review || {};
    if (review.comparability !== 'confirmed') missing.push('图片/款式可比性审核');
    for (const [key, label] of Object.entries({ priceVerified: 'SKU价格核验', shippingVerified: '运费核验', skuVerified: '规格核验', materialVerified: '材质档次核验', salesVerified: '30天销量核验' })) {
      if (review[key] !== true) missing.push(label);
    }
    if (!review.reviewedBy || !review.evidence) missing.push('审核人和证据来源说明');
    const checkedAt = Date.parse(review.checkedAt || '');
    const age = (Number(now) - checkedAt) / 86400000;
    if (!Number.isFinite(checkedAt) || age < 0 || age > maxEvidenceAgeDays) missing.push(`有效审核日期（不晚于当前、距今不超过${maxEvidenceAgeDays}天）`);
    const status = reasons.length ? 'excluded' : missing.length ? 'needs_review' : 'eligible_for_pricing';
    return {
      ...row, shipping, features: f, priceRangeUsd: price, sales30d,
      screening: { status, reasons, warnings, missingEvidence: [...new Set(missing)],
        // 只输出已核验且规格匹配的到手价，绝不把区间下限/未知运费用于定价。
        landedPriceUsd: status === 'eligible_for_pricing' ? Math.round((price.min + shipping) * 100) / 100 : null },
    };
  });
  return {
    styleCode: group.styleCode, target: { id: target.id, title: target.title, features: feature },
    sourceUrl: group.sourceUrl || '', capturedAt: group.capturedAt || '', rows,
    summary: { total: rows.length, excluded: rows.filter(r => r.screening.status === 'excluded').length,
      needsReview: rows.filter(r => r.screening.status === 'needs_review').length,
      eligibleForPricing: rows.filter(r => r.screening.status === 'eligible_for_pricing').length },
  };
}

export async function main(argv = process.argv.slice(2)) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    if (!['--input', '--db', '--styles', '--out'].includes(key) || !argv[i + 1] || args[key]) throw new Error('参数错误：需要 --input <JSON> --out <新JSON>；可选 --db <SQLite> --styles <逗号分隔款号>');
    args[key] = argv[i + 1];
  }
  if (!args['--input'] || !args['--out']) throw new Error('必须指定 --input 和 --out');
  const inputPath = resolve(args['--input']), out = resolve(args['--out']);
  if (out.toLowerCase() === inputPath.toLowerCase() || existsSync(out)) throw new Error('输出文件已存在或与输入相同，拒绝覆盖');
  if (!existsSync(dirname(out)) || !statSync(dirname(out)).isDirectory()) throw new Error('输出目录不存在');
  const input = JSON.parse(readFileSync(inputPath, 'utf8'));
  if (!Array.isArray(input.results)) throw new Error('输入必须有results数组');
  const styles = args['--styles'] ? args['--styles'].split(',').filter(Boolean) : null;
  const groups = input.results.filter(r => !styles || styles.includes(r.styleCode));
  if (styles?.some(s => !groups.some(r => r.styleCode === s))) throw new Error('部分指定款号没有输入数据');
  if (!groups.length) throw new Error('没有可筛选数据');
  let db;
  try {
    if (args['--db']) {
      const { DatabaseSync } = await import('node:sqlite');
      db = new DatabaseSync(resolve(args['--db']), { readOnly: true });
    }
    const results = groups.map(group => {
      let target = group.target;
      if (db) {
        const record = db.prepare('SELECT id,title,tags_json FROM tk_products WHERE id=?').get(group.productId);
        if (!record) throw new Error(`数据库没有目标商品 ${group.productId}`);
        target = { id: record.id, title: record.title, tags: JSON.parse(record.tags_json || '{}') };
      }
      return screenGroup(group, target);
    });
    const report = { version: 1, generatedAt: new Date().toISOString(), mode: 'offline_rules_with_evidence_gates',
      limitations: ['初筛依据标题/已有标签，不执行模型看图或网站访问', '规则排除可能有误判，保留原记录供复核', '仅已核实证据齐全记录可标记eligible_for_pricing，不自动批准采购', '不统计均价/分位数，不修改正式竞品、定价或供应链状态', '未知规格和运费不得按区间最低价或0补齐', '没有familyId时仅按商品ID去重，不能保证识别跨链接同款'], results };
    writeFileSync(out, JSON.stringify(report, null, 2), { flag: 'wx' });
    console.log(JSON.stringify({ output: out, results: results.map(r => ({ styleCode: r.styleCode, ...r.summary })) }, null, 2));
    return report;
  } finally { db?.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
