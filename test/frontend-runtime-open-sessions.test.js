import test from 'node:test';
import assert from 'node:assert/strict';
import { collectOpenSessionIds } from '../public/src/modules/runtime-open-sessions.js';

// 回归场景输入形态按实测（返修工单 2）：服务端在线快照里宿主条目的
// runtime_session_id 是在线子运行时 id 的镜像；宿主的 active_workspace_session_id
// 是「上次激活」指针（C，运行时已关），子条目才是真实在线会话（N）。
const HOST = 'programming-helper';
const regressionAgents = [
  { id: HOST, source: 'prebuilt', runtime_session_id: 'agent-1', connected: true,
    active_workspace_session_id: 'C' },
  { id: 'rt-child', source: 'child', parent_id: HOST, runtime_session_id: 'agent-1',
    connected: true, active_workspace_session_id: 'N' },
];

test('connected child runtime entries are counted as open sessions', () => {
  const ids = collectOpenSessionIds([
    { id: 'rt-a', source: 'external', parent_id: HOST, active_workspace_session_id: 's-a', connected: true },
    { id: 'rt-b', source: 'external', parent_id: HOST, active_workspace_session_id: 's-b', connected: true },
  ], HOST);
  assert.deepEqual([...ids].sort(), ['s-a', 's-b']);
});

test('host entry sharing a child runtime id is deduplicated to the child session', () => {
  const ids = collectOpenSessionIds(regressionAgents, HOST);
  assert.deepEqual([...ids], ['N']);
});

test('resident host runtime without a child representative counts its active session', () => {
  const ids = collectOpenSessionIds([
    { id: HOST, source: 'prebuilt', runtime_session_id: 'agent-9', connected: true,
      active_workspace_session_id: 's-host' },
  ], HOST);
  assert.deepEqual([...ids], ['s-host']);
});

test('disconnected child session is excluded but its runtime id still dedupes the host entry', () => {
  // 与侧栏 childRuntimeIds 同规则：离线子条目仍代表该 runtime，宿主条目不得顶替。
  const ids = collectOpenSessionIds([
    { id: HOST, source: 'prebuilt', runtime_session_id: 'agent-1', connected: true,
      active_workspace_session_id: 'C' },
    { id: 'rt-child', source: 'child', parent_id: HOST, runtime_session_id: 'agent-1',
      connected: false, active_workspace_session_id: 'N' },
  ], HOST);
  assert.deepEqual([...ids], []);
});

test('host entry with connected false is not counted', () => {
  const ids = collectOpenSessionIds([
    { id: HOST, source: 'prebuilt', runtime_session_id: 'agent-9', connected: false,
      active_workspace_session_id: 's-host' },
  ], HOST);
  assert.deepEqual([...ids], []);
});

test('child entries owned by another app via sidebar_entry_id are excluded', () => {
  const ids = collectOpenSessionIds([
    { id: 'rt-other', source: 'external', parent_id: HOST, sidebar_entry_id: 'memo',
      active_workspace_session_id: 's-other', connected: true },
    { id: 'rt-mine', source: 'external', parent_id: HOST, sidebar_entry_id: HOST,
      active_workspace_session_id: 's-mine', connected: true },
  ], HOST);
  assert.deepEqual([...ids], ['s-mine']);
});

test('empty host id or non-array agents return an empty set', () => {
  assert.equal(collectOpenSessionIds(regressionAgents, '').size, 0);
  assert.equal(collectOpenSessionIds(regressionAgents, null).size, 0);
  assert.equal(collectOpenSessionIds(null, HOST).size, 0);
  assert.equal(collectOpenSessionIds('not-array', HOST).size, 0);
});
