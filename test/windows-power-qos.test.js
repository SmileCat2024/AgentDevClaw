import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { requestHighPerformance, resolveHelperPath } from '../server/runtime-executor/windows-power-qos.js';

const isWindows = process.platform === 'win32';

test('requestHighPerformance：非法 pid 直接忽略、不抛错', () => {
  assert.doesNotThrow(() => {
    requestHighPerformance(0);
    requestHighPerformance(-1);
    requestHighPerformance('abc');
    requestHighPerformance(undefined);
  });
});

test('requestHighPerformance：把存活子进程的电源节流状态设为高性能（control=1 state=0）',
  { skip: !isWindows && '仅 Windows 有电源节流策略' }, async () => {
    const helper = resolveHelperPath();
    assert.ok(helper, 'native helper 应可用');
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'], { stdio: 'ignore', windowsHide: true });
    try {
      requestHighPerformance(child.pid);
      let state = '';
      for (let i = 0; i < 60; i++) {
        try {
          state = execFileSync(helper, ['--query', String(child.pid)], { encoding: 'utf8' }).trim();
        } catch { /* 进程可能已退出 */ }
        if (/control=1 state=0/.test(state)) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.match(state, /control=1 state=0/);
    } finally {
      child.kill();
    }
  });
