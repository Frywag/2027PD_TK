// 看图打标锚定测试（scripts/vision-check.mjs）：用假模型核对打分和结论——照抄标题的模型要被抓出来，看图的模型不能被冤枉。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { APP_DIR } from '../src/config.mjs';
import { KEYS, AXES, tagFromText } from '../src/domain/tagging.mjs';
import { runOne, score, verdict, parseArgs } from '../scripts/vision-check.mjs';

const DIR = join(APP_DIR, 'scripts', 'vision-check');
const data = JSON.parse(readFileSync(join(DIR, 'cases.json'), 'utf8'));
const config = { vlm: { maxTokens: 320 } };
const images = { small: 'data:image/jpeg;base64,AA==', large: 'data:image/jpeg;base64,AA==' };

/** 假模型：behavior = look（按正确答案答）或 copy（标题里有关键词就照抄）。 */
function fakeLlm(c, behavior) {
  return {
    async chat(messages) {
      const text = messages[1].content.find((p) => p.type === 'text').text;
      const title = (text.match(/标题：(.*)/) || [])[1] || '';
      const keys = ((text.match(/要输出的键：(.*)/) || [])[1] || '').split(',');
      const fromTitle = tagFromText(title).axes;
      const out = { u: [] };
      for (const k of keys) {
        if (!KEYS[k]) continue;
        const axis = KEYS[k][1];
        if (behavior === 'copy' && fromTitle[axis]) out[k] = fromTitle[axis].value;
        else if (c.truth[axis]) out[k] = c.truth[axis][0];
      }
      return { text: JSON.stringify(out), json: out, outputTokens: 40, tokensPerSecond: 30 };
    },
  };
}

async function runAll(behavior) {
  const results = [];
  for (const c of data.cases) for (const mode of ['image', 'real', 'wrong']) results.push(await runOne({ llm: fakeLlm(c, behavior), config, c, mode, recheck: true, images }));
  const s = score(data.cases, results, ['image', 'real', 'wrong']);
  return { s, v: verdict(s), results };
}

test('测试数据：图片都在，答案都在词表里，错标题每个计分轴都唱反调', () => {
  assert.ok(data.cases.length >= 8);
  for (const c of data.cases) {
    assert.ok(existsSync(join(DIR, c.file)), `缺图 ${c.file}`);
    const wrong = Object.fromEntries(Object.entries(tagFromText(c.wrong_title).axes).map(([a, x]) => [a, x.value]));
    for (const [axis, ok] of Object.entries(c.truth)) {
      for (const v of ok) assert.ok(AXES[axis].values.includes(v), `${c.id} ${axis}=${v} 不在词表`);
      assert.ok(wrong[axis] && !ok.includes(wrong[axis]), `${c.id} 的错标题在 ${axis} 上没写错`);
    }
  }
});

test('看图的模型：错标题也判对，抄标题率 0，结论是“在看图”', async () => {
  const { s, v } = await runAll('look');
  assert.equal(s.modes.image.first.ok, s.modes.image.first.n);
  assert.equal(s.modes.wrong.first.ok, s.modes.wrong.first.n);
  assert.equal(s.copy.first, 0);
  assert.equal(v.level, 'good');
  // 错标题和图冲突 → 合并时进复核；假模型复核还按图答，最终入库全对
  assert.ok(s.modes.wrong.rechecks > 0);
  assert.equal(s.modes.wrong.final.ok, s.modes.wrong.final.n);
});

test('照抄标题的模型：错标题全抄，结论是“抄标题”，并指出合并抓不到', async () => {
  const { s, v } = await runAll('copy');
  assert.equal(s.copy.first, s.copy.n);
  assert.equal(s.modes.wrong.first.ok, 0);
  assert.equal(v.level, 'bad');
  assert.ok(v.lines.some((l) => /不会进复核/.test(l)));
  // 只看图这一组不受影响
  assert.equal(s.modes.image.first.ok, s.modes.image.first.n);
});

test('命令行参数', () => {
  assert.deepEqual(parseArgs(['--modes', 'wrong,image', '--cases', '1,03', '--no-recheck', '--open']), { open: true, modes: ['wrong', 'image'], cases: ['01', '03'], recheck: false });
  assert.deepEqual(parseArgs([]).modes, ['image', 'real', 'wrong']);
});

test('标题关键词：颜色整词匹配，“Check Size Chart”不算格纹', () => {
  const axes = (t) => Object.fromEntries(Object.entries(tagFromText(t).axes).map(([a, x]) => [a, x.value]));
  assert.equal(axes('Cotton-Elastane Stripe Polo Dress').color_family, undefined, 'Elastane 里的 tan 不是棕色');
  assert.equal(axes('Tan Linen Dress').color_family, '棕卡其');
  assert.equal(axes('Floral Dress, Check Size Chart').motif, '大花卉');
  assert.equal(axes('Solid/Print Dress, Check Size Chart').motif, '纯色');
  assert.equal(axes('Red Checked Dress').motif, '格纹');
});
