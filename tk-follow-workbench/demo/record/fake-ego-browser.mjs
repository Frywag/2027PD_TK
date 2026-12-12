// 假的 `ego-browser nodejs`：录制演示数据时代替主机上的 Ego Lite。
// 真的适配层（src/providers/ego-adapter.mjs 的 spawnBrowser）照常起进程、从 stdin 写脚本、逐行读 __EGO_ITEM__ / __EGO_LOG__、
// 最后读 __EGO_RESULT__；这里按脚本内容认出是哪个动作，回出和真 Ego 一样结构的行。不访问任何网站。
// 状态（每款第几次被采）放在 DEMO_FAKE_EGO_STATE 指的 JSON 文件里：第 2 款第一次采会遇到滑块验证。
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { RESULT_MARKER } from '../../src/providers/ego-adapter.mjs';
import { ITEM_MARKER, LOG_MARKER, RESULT_LINE } from '../../src/providers/echotik-detail.mjs';
import { detailItem, P2 } from './dataset.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const statePath = process.env.DEMO_FAKE_EGO_STATE || '';
const loadState = () => { try { return JSON.parse(readFileSync(statePath, 'utf8')); } catch { return { attempts: {} }; } };
const saveState = (s) => { if (statePath) writeFileSync(statePath, JSON.stringify(s)); };
const out = (line) => process.stdout.write(`${line}\n`);
// 每款之间 0.8–1.5 秒（真机每款约 1 分钟；演示按比例缩短）
const gap = (seed) => 800 + ((seed * 7919) % 700);

async function readStdin() {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

const V2 = { taskSpace: true, listTaskSpaces: true, claimTaskSpace: true, takeOverTaskSpace: true, task: { tabs: true, page: true, adopt: true, pages: true, newPage: true, finish: true, handOff: true, waitForControl: true } };
const FUNCTIONS = Object.fromEntries(['listTaskSpaces', 'profiles', 'taskSpace', 'listTabs', 'switchTab', 'closeTab', 'openOrReuseTab', 'gotoAndWait', 'pageInfo', 'js', 'wait', 'scrollBy', 'uploadFile'].map((n) => [n, true]));

async function main() {
  const script = await readStdin();
  const detail = script.match(/^const ECHOTIK_DETAIL_CONFIG = (\{.*\});$/m);
  if (detail) return runDetail(JSON.parse(detail[1]));
  const payload = JSON.parse((script.match(/^const payload = (\{.*\});$/m) || [, '{}'])[1]);
  const action = (script.match(/action: (['"])([\w-]+)\1/) || [])[2] || '';
  if (action === 'status') {
    await sleep(260);
    out(RESULT_MARKER + JSON.stringify({ ok: true, action: 'status', legacy: true, taskSpaceId: 2, page: { url: 'https://echotik.live/products', title: 'EchoTik' }, functions: FUNCTIONS, v2: V2 }));
    return 0;
  }
  if (action === 'profiles') {
    await sleep(320);
    out(RESULT_MARKER + JSON.stringify({
      ok: true, action: 'profiles', taskSpaceId: 1,
      profiles: [{ id: 'Default', name: '默认' }, { id: 'Profile 2', name: '选品 · 美国站' }],
      spaces: [
        { id: 2, name: 'tkf-health', ownership: 'agent', profileId: 'Default', profileName: '默认' },
        { id: 7, name: 'tkfu-demo-echotik', ownership: 'agent', profileId: 'Default', profileName: '默认' },
        { id: 9, name: '选品-手动', ownership: 'user', profileId: 'Profile 2', profileName: '选品 · 美国站' },
      ],
    }));
    return 0;
  }
  if (action === 'echotik-check') {
    await sleep(2400);
    const gate = { url: 'https://echotik.live/products', title: 'EchoTik - 商品库', captcha: false, quota: false, rate: false, login: false, loggedIn: true, blocked: false };
    out(RESULT_MARKER + JSON.stringify({ ok: true, action: 'echotik-check', taskSpaceId: 7, tab: { reused: true, reloaded: true }, gate, page: { url: gate.url, title: gate.title }, loggedIn: true }));
    return 0;
  }
  out(RESULT_MARKER + JSON.stringify({ ok: false, action, error: `演示用的假 Ego 不支持 ${action || '这个动作'}` }));
  return 1;
}

async function runDetail(config) {
  const state = loadState();
  const processed = [];
  let attempted = 0;
  let stopped = false;
  const taskSpaceId = config.spaceId ?? 7;
  await sleep(900);
  for (const target of config.targets) {
    if ((target.complete || []).length === 3) continue;
    if (config.stopPath && existsSync(config.stopPath)) { stopped = true; out(LOG_MARKER + JSON.stringify({ at: new Date().toISOString(), status: 'stop-file', before: target.id })); break; }
    attempted += 1;
    const n = (state.attempts[target.id] || 0) + 1;
    state.attempts[target.id] = n;
    saveState(state);
    await sleep(gap(attempted + target.id.length + n));
    processed.push(target.id);
    if (target.id === P2.id && n === 1) {
      // 打开详情页时弹出滑块：这一款记成被验证挡住，交还窗口，整批报 ECHOTIK_CAPTCHA
      out(ITEM_MARKER + JSON.stringify({ id: target.id, rank: target.rank, url: target.url, overview: null, daily: null, reviews: null, issues: {}, ms: {}, blocked: 'ECHOTIK_CAPTCHA' }));
      const raw = 'ECHOTIK_CAPTCHA: Login or verification required in EgoLite';
      out(LOG_MARKER + JSON.stringify({ at: new Date().toISOString(), status: 'stopped', issue: `Error: ${raw}` }));
      out(RESULT_LINE + JSON.stringify({ ok: false, code: 'ECHOTIK_CAPTCHA', error: raw, attempted, stopped: false, consecutiveFailures: 0, processed, taskSpaceId }));
      return 1;
    }
    const item = detailItem(target.id, { start: config.start, end: config.end, rank: target.rank, complete: target.complete || [] });
    out(ITEM_MARKER + JSON.stringify(item || { id: target.id, rank: target.rank, url: target.url, overview: null, daily: null, reviews: null, issues: { overview: 'Error: 详情页未加载：打开链接超时，待重试' }, ms: {} }));
  }
  await sleep(300);
  out(RESULT_LINE + JSON.stringify({ ok: true, attempted, stopped, consecutiveFailures: 0, processed, taskSpaceId }));
  return 0;
}

main().then((code) => { process.exitCode = code; }, (error) => { out(RESULT_MARKER + JSON.stringify({ ok: false, error: String(error?.message || error) })); process.exitCode = 1; });
