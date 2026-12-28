// 步骤状态：历史遗留的 blocked/failed 不能把当前步骤一直标红
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { projectSteps } from '../src/pipeline/steps.mjs';

const stubRepo = (selections = []) => ({
  listBrands: () => [], brandStats: () => ({}), countProjectProducts: () => ({ kept: 0, dropped: 0, tagged: 0, gridded: 0 }),
  listFunnel: () => [], listSelections: () => selections, detailCoverage: () => new Map(), projectCandidateIds: () => [],
  listAssets: () => [], listGenerations: () => [],
});
const stubStore = (jobs) => ({ listJobs: () => jobs });

test('同一步骤后续已有成功任务时，旧 blocked 不再算当前卡点', () => {
  const selections = [{ id: 's1', productId: 'p1', styleCode: 'QYFTK109', pricing: { suggestedPrice: 37.38 }, competitors: { stats: {} } }];
  const jobs = [
    { id: 'j_new', type: 'competitors.pricing', status: 'done', title: '定价', createdAt: '2026-12-22T07:31:00.000Z', finishedAt: '2026-12-22T07:31:00.000Z', message: '完成' },
    { id: 'j_old', type: 'competitors.collect', status: 'blocked', title: '以图搜款补竞品', createdAt: '2026-12-16T08:36:36.000Z', message: 'ECHOTIK_QUOTA：Echotik 今天的访问量已用完，明天再继续。' },
  ];
  const project = { id: 'p1', brandIds: [], stepState: { workflow12: { pricing: { complete: false, message: '定价仅目标自锚，竞品 0 款' } } } };
  const steps = projectSteps({ store: stubStore(jobs), repo: stubRepo(selections), project });
  const step5 = steps.find((s) => s.no === 5);
  assert.equal(step5.state, 'partial');
  assert.equal(step5.blockedJob, null);
  assert.equal(step5.runningJob, null);
  assert.ok(step5.hints.includes('定价仅目标自锚，竞品 0 款'));
  assert.equal(step5.metrics['已定价'], 0);
});

test('没有更新的任务时，当前 blocked 仍然标红并给出可继续的任务', () => {
  const jobs = [
    { id: 'j_block', type: 'competitors.collect', status: 'blocked', title: '以图搜款补竞品', createdAt: '2026-12-22T06:00:00.000Z', message: 'ECHOTIK_LOGIN_REQUIRED' },
    { id: 'j_old', type: 'competitors.collect', status: 'done', title: '以图搜款补竞品', createdAt: '2026-12-20T06:00:00.000Z', message: '完成' },
  ];
  const project = { id: 'p1', brandIds: [], stepState: {} };
  const steps = projectSteps({ store: stubStore(jobs), repo: stubRepo([]), project });
  const step5 = steps.find((s) => s.no === 5);
  assert.equal(step5.state, 'blocked');
  assert.equal(step5.blockedJob.id, 'j_block');
});
