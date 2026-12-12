// Windows 适配：命令行工具的 .cmd / .ps1 包装怎么起、Ego Lite 怎么唤起。在任何系统上都能跑（平台和环境变量是注入的）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { resolveWindowsCommand, windowsSpawnPlan } from '../src/lib/spawn-cli.mjs';
import { createMonitor } from '../src/host/monitor.mjs';

test('Windows 找命令：按 PATH + PATHEXT，.cmd 优先于无扩展名的 sh 脚本，也认 .ps1 和写全的路径', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tkf-win-'));
  const a = join(dir, 'a'); const b = join(dir, 'b dir'); const c = join(dir, 'c');
  for (const d of [a, b, c]) mkdirSync(d);
  writeFileSync(join(a, 'ego-browser'), '#!/bin/sh\n');
  writeFileSync(join(a, 'ego-browser.cmd'), '@echo off\r\n');
  writeFileSync(join(b, 'only-ps.ps1'), 'Write-Host 1\r\n');
  writeFileSync(join(c, 'python.exe'), '');
  const env = { PATH: [a, `"${b}"`, c].join(';'), PATHEXT: '.COM;.EXE;.BAT;.CMD' };
  assert.deepEqual(resolveWindowsCommand('ego-browser', env), { file: join(a, 'ego-browser.cmd'), kind: 'cmd' });
  assert.deepEqual(resolveWindowsCommand('only-ps', env), { file: join(b, 'only-ps.ps1'), kind: 'ps1' });
  assert.deepEqual(resolveWindowsCommand('python', env), { file: join(c, 'python.exe'), kind: 'exe' });
  assert.deepEqual(resolveWindowsCommand(`"${join(a, 'ego-browser.cmd')}"`, env), { file: join(a, 'ego-browser.cmd'), kind: 'cmd' });
  assert.equal(resolveWindowsCommand('missing-tool', env), null);

  // .cmd 经 cmd.exe /s /c 起，路径带空格要加引号、参数原样传；不弹窗口
  writeFileSync(join(b, 'tool.cmd'), '');
  const cmd = windowsSpawnPlan('tool', ['nodejs'], { stdio: 'pipe' }, { ...env, ComSpec: 'C:\\Windows\\system32\\cmd.exe' });
  assert.equal(cmd.file, 'C:\\Windows\\system32\\cmd.exe');
  assert.deepEqual(cmd.args, ['/d', '/s', '/c', `""${join(b, 'tool.cmd')}" nodejs"`]);
  assert.equal(cmd.options.windowsVerbatimArguments, true);
  assert.equal(cmd.options.windowsHide, true);
  assert.equal(cmd.options.stdio, 'pipe');
  const ps = windowsSpawnPlan('only-ps', ['nodejs'], {}, env);
  assert.equal(ps.file, 'powershell.exe');
  assert.deepEqual(ps.args.slice(-3), ['-File', join(b, 'only-ps.ps1'), 'nodejs']);
  const exe = windowsSpawnPlan('python', ['--version'], {}, env);
  assert.deepEqual([exe.file, exe.args], [join(c, 'python.exe'), ['--version']]);
  // 找不到就按原名起，让系统报 ENOENT（适配层翻成“找不到 ego-browser 命令”）
  assert.equal(windowsSpawnPlan('missing-tool', [], {}, env).file, 'missing-tool');
});

test('Windows 唤起 Ego Lite：有 EGO_APP_PATH 用 PowerShell Start-Process 打开，没有就说清楚', async () => {
  const events = [];
  const store = { event: (...a) => events.push(a), listJobs: () => [] };
  const calls = [];
  const exec = async (cmd, args) => { calls.push([cmd, args]); return { ok: true, stdout: '', stderr: '', error: '' }; };
  const base = { ego: { appName: 'Ego Lite', autoLaunch: true, disabled: false, spacePrefix: 'tkf' } };
  const none = createMonitor({ ego: {}, store, config: { ...base, ego: { ...base.ego, appPath: '' } }, platform: 'win32', exec });
  const r1 = await none.launchEgo({ manual: true });
  assert.equal(r1.ok, false);
  assert.match(r1.error, /EGO_APP_PATH/);
  assert.equal(calls.length, 0);
  const withPath = createMonitor({ ego: {}, store, config: { ...base, ego: { ...base.ego, appPath: "C:\\Users\\me\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Ego Lite's.lnk" } }, platform: 'win32', exec });
  const r2 = await withPath.launchEgo({ manual: true });
  assert.equal(r2.ok, true);
  assert.equal(calls[0][0], 'powershell.exe');
  assert.equal(calls[0][1].at(-1), "Start-Process -FilePath 'C:\\Users\\me\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Ego Lite''s.lnk'");
  const mac = createMonitor({ ego: {}, store, config: base, platform: 'darwin', exec });
  await mac.launchEgo();
  assert.deepEqual(calls[1], ['open', ['-a', 'Ego Lite']]);
});
