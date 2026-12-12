// 看图打标测试（scripts/vision-check.mjs）：用假模型核对打分和结论——标题优先这一组要分清“标题定下的”和“模型补的”各对了多少。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { APP_DIR } from '../src/config.mjs';
import { tagFromText, textSettled } from '../src/domain/tagging.mjs';
import { defaultTaxonomy } from '../src/domain/taxonomy.mjs';
import { runOne, score, verdict, parseArgs } from '../scripts/vision-check.mjs';

const DIR = join(APP_DIR, 'scripts', 'vision-check');
const data = JSON.parse(readFileSync(join(DIR, 'cases.json'), 'utf8'));
const tx = defaultTaxonomy();
const config = { vlm: { maxTokens: 320 } };
const images = { small: 'data:image/jpeg;base64,AA==', large: 'data:image/jpeg;base64,AA==' };

/** 假模型：look = 按正确答案答（有候选就在候选里挑）；blind = 永远答词表第一个值（看不懂图的模型）。 */
function fakeLlm(c, behavior) {
  return {
    async chat(messages) {
      const text = messages[1].content.find((p) => p.type === 'text').text;
      const keys = ((text.match(/要输出的键：(.*)/) || [])[1] || '').split(',');
      const cands = Object.fromEntries([...((text.match(/候选：(.*)/) || [])[1] || '').matchAll(/(\w+) 只在 (\S+) 里选/g)].map((m) => [m[1], m[2].split('/')]));
      const out = { u: [] };
      for (const k of keys) {
        if (!tx.keys[k]) continue;
        const axis = tx.keys[k][1];
        const options = cands[k] || tx.axes[axis].values;
        if (behavior === 'blind') out[k] = options[0];
        else out[k] = (c.truth[axis] || []).find((v) => options.includes(v)) || options[0];
      }
      return { text: JSON.stringify(out), json: out, outputTokens: 10 + keys.length * 5, tokensPerSecond: 30 };
    },
  };
}

async function runAll(behavior, cases = data.cases) {
  const results = [];
  for (const c of cases) for (const mode of ['image', 'real']) results.push(await runOne({ llm: fakeLlm(c, behavior), config, c, mode, recheck: true, images, tx }));
  const s = score(cases, results, ['image', 'real'], tx);
  return { s, v: verdict(s), results };
}

test('测试数据：图片都在，答案都在词表里', () => {
  assert.ok(data.cases.length >= 8);
  for (const c of data.cases) {
    assert.ok(existsSync(join(DIR, c.file)), `缺图 ${c.file}`);
    for (const [axis, ok] of Object.entries(c.truth)) for (const v of ok) assert.ok(tx.axes[axis].values.includes(v), `${c.id} ${axis}=${v} 不在词表`);
  }
});

test('连衣裙库在 10 款真实标题上：标题定下的判断全对', () => {
  let settled = 0;
  for (const c of data.cases) {
    const text = tagFromText(c.title);
    for (const [axis, ok] of Object.entries(c.truth)) {
      const e = text.all[axis];
      if (!textSettled(e)) continue;
      settled++;
      assert.ok(ok.includes(e.value), `${c.id} ${axis}：标题取成 ${e.value}（${e.hit}），应为 ${ok.join('/')}`);
    }
  }
  assert.ok(settled >= 15, `标题至少定下 15 个判断，实际 ${settled}`);
});

test('看图准的模型：两组都全对，标题优先每款问的轴更少，结论是好', async () => {
  const { s, v, results } = await runAll('look');
  assert.equal(s.modes.image.final.ok, s.modes.image.final.n);
  assert.equal(s.modes.real.final.ok, s.modes.real.final.n);
  assert.ok(s.bySource.title.n >= 15 && s.bySource.title.ok === s.bySource.title.n);
  assert.ok(s.bySource.model.n > 0);
  const asked = (m) => results.filter((r) => r.mode === m).reduce((a, r) => a + r.asked.length, 0);
  assert.ok(asked('real') < asked('image') * 0.75, '标题优先每款问的轴明显更少');
  assert.equal(v.level, 'good');
  assert.ok(v.lines.some((l) => /标题直接定下的判断 \d+ 个，对 \d+ 个/.test(l)));
  // 只说 floral 的款（06 是同色立体花），模型在候选里选：候选里要有纯色/暗纹提花
  const r06 = results.find((r) => r.id === '06' && r.mode === 'real');
  assert.deepEqual(r06.candidates.motif, ['大花卉', '小碎花', '暗纹提花', '纯色']);
});

test('看不懂图的模型：标题优先靠标题撑住，结论指出模型补的判断差', async () => {
  const { s, v } = await runAll('blind');
  assert.ok(s.modes.real.final.ok > s.modes.image.final.ok + 5, '标题定下的轴不受模型影响');
  assert.ok(s.bySource.model.ok / s.bySource.model.n < 0.5);
  assert.ok(v.lines.some((l) => /模型看图补的判断只对了/.test(l)));
  assert.ok(v.lines.some((l) => /只看图的准确率只有/.test(l)));
});

test('标题关键词取错时，报告点出是哪一款哪一轴', async () => {
  const wrong = [{ ...data.cases[1], title: 'Women Polka Dot Dress' }];
  const { s, v } = await runAll('look', wrong);
  assert.equal(s.keyword.wrong.length, 1);
  assert.equal(s.keyword.wrong[0].axis, 'motif');
  assert.equal(s.cells['02|real|motif'].ok, false, '标题优先：标题错了就跟着错（所以关键词要准）');
  assert.ok(v.lines.some((l) => /标题关键词取错 1 处：02 motif 取成了 波点（polka dot），应为 条纹/.test(l)));
});

test('命令行参数', () => {
  assert.deepEqual(parseArgs(['--modes', 'real,image', '--cases', '1,03', '--no-recheck', '--open', '--taxonomy', 'dress']), { open: true, modes: ['real', 'image'], cases: ['01', '03'], recheck: false, taxonomy: 'dress' });
  assert.deepEqual(parseArgs([]).modes, ['image', 'real']);
  assert.deepEqual(parseArgs(['--modes', 'wrong']).modes, ['image', 'real'], '错标题这一组已经去掉');
});
