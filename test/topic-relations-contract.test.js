/**
 * 主题详情「对话关系图」的服务端 → 前端衔接契约。
 *
 * 两端各有单测，但夹具是各自手写的：服务端单测断言 getTopicGroups 的输出形状，
 * 前端单测按同一个设想手写 relations 喂给渲染。如果服务端真实输出的字段名、
 * 嵌套层级或经 JSON 边界后的形态与前端读取的设想不一致，两组单测都会通过，
 * 而用户看到的图是空的（或没有连线）。
 *
 * 这里不经过手写夹具：隔离临时数据根 → 真实 getTopicGroups → JSON 往返（等同
 * HTTP 响应体）→ 真实 buildTopicGraphModel / layoutTopicGraph。预期值按夹具里
 * 「哪个会话引用了哪个、在哪个目录」的事实手推，不取自任何一端的运行结果。
 * 全部跑在临时数据根上，不读真实用户数据目录。
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { getTopicGroups, resetRelationsMemo } from '../server/session-relations/projection.js';
import { buildTopicGraphModel, layoutTopicGraph, TOPIC_GRAPH_METRICS } from '../public/src/modules/topic-graph-layout.js';

// ── 测试数据根 ────────────────────────────────────────────────────
// 形态同 session-relations-projection.test.js：workspaces/programming-helper/
// sessions 下的 JSON 索引与快照（无 index.db 时的回退路径），线程索引在
// threads/index.json。
//
// 主题簇（5 个线程，全部互相连通）：
//   wt-src    目录 D:/a            引用 下游（两次）、其他目录的中转
//   wt-dst    目录 D:/a，2 代      最新一代引用 源线程（与 wt-src 互引）
//   wt-bridge 目录 D:/b            引用 源线程、其他目录的叶子（与 wt-src 互引）
//   wt-leaf   目录 D:/b            没有引用
//   wt-proj   目录 D:/a，项目 prj_1 引用 源线程
// 会话号与线程号用真实数据的形态（带连字符），确认引用行解析不依赖简写 id。

const REF_HEADER = '[会话引用] 用户在本条消息中引用了以下会话（标题由 AI 自动生成，仅供参考）：';

const refReminder = (sessionId, title) => ({
  role: 'system',
  source: 'session-reference',
  content: [REF_HEADER, `- ${sessionId}「${title}」 — agentId: programming-helper（身份: main）`, '建议先用 session_read_overview 阅读概览。'].join('\n'),
});

const SESSIONS = {
  src: { id: 'session-1114-1000-src', updatedAt: '2026-11-14T10:00:00.000Z', openDirectory: 'D:/a' },
  dstOld: { id: 'session-1114-0900-dst', updatedAt: '2026-11-14T09:00:00.000Z', openDirectory: 'D:/a' },
  dstNew: { id: 'session-1114-0940-dst', updatedAt: '2026-11-14T09:40:00.000Z', openDirectory: 'D:/a' },
  bridge: { id: 'session-1114-0950-bridge', updatedAt: '2026-11-14T09:50:00.000Z', openDirectory: 'D:/b' },
  leaf: { id: 'session-1114-0930-leaf', updatedAt: '2026-11-14T09:30:00.000Z', openDirectory: 'D:/b' },
  proj: { id: 'session-1114-0920-proj', updatedAt: '2026-11-14T09:20:00.000Z', projectId: 'prj_1', openDirectory: 'D:/a' },
};

// 手推的预期（依据是上面夹具里的引用关系与目录归属，不是任何一端的输出）
const EVERY_CONVERSATION = ['wt-bridge', 'wt-dst', 'wt-leaf', 'wt-proj', 'wt-src'];
const IN_DIRECTORY_A = ['wt-dst', 'wt-proj', 'wt-src'];
const IN_PROJECT = ['wt-proj'];
const OUTSIDE_DIRECTORY_A = [['wt-bridge', 'D:/b'], ['wt-leaf', 'D:/b']];
const LATEST_GENERATION = [
  ['wt-bridge', SESSIONS.bridge.id],
  ['wt-dst', SESSIONS.dstNew.id],
  ['wt-leaf', SESSIONS.leaf.id],
  ['wt-proj', SESSIONS.proj.id],
  ['wt-src', SESSIONS.src.id],
];
const REFERENCES = [
  ['wt-bridge', 'wt-leaf', 1],
  ['wt-bridge', 'wt-src', 1],
  ['wt-dst', 'wt-src', 1],
  ['wt-proj', 'wt-src', 1],
  ['wt-src', 'wt-bridge', 1],
  ['wt-src', 'wt-dst', 2],
];

const byJson = (a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b));
const sorted = (rows) => [...rows].sort(byJson);

let dataRoot;

async function writeJson(relativePath, value) {
  const file = path.join(dataRoot, ...relativePath);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(value));
}

const snapshotOf = (messages) => ({ runtime: { context: { messages } } });

async function buildFixture() {
  await writeJson(['threads', 'index.json'], {
    threads: [
      { threadId: 'wt-src', agentId: 'programming-helper', title: '源线程', sessionIds: [SESSIONS.src.id] },
      { threadId: 'wt-dst', agentId: 'programming-helper', workspaceId: 'other-workspace', title: '下游', sessionIds: [SESSIONS.dstOld.id, SESSIONS.dstNew.id] },
      { threadId: 'wt-bridge', agentId: 'programming-helper', title: '其他目录的中转', sessionIds: [SESSIONS.bridge.id] },
      { threadId: 'wt-leaf', agentId: 'programming-helper', title: '其他目录的叶子', sessionIds: [SESSIONS.leaf.id] },
      { threadId: 'wt-proj', agentId: 'programming-helper', title: '同目录项目内', sessionIds: [SESSIONS.proj.id] },
    ],
  });
  await writeJson(['workspaces', 'programming-helper', 'sessions', 'index.json'], { sessions: Object.values(SESSIONS) });
  const { src, dstOld, dstNew, bridge, leaf, proj } = SESSIONS;
  await writeJson(['workspaces', 'programming-helper', 'sessions', `${src.id}.json`], snapshotOf([
    refReminder(dstOld.id, '下游会话'),
    refReminder(dstOld.id, '下游会话'), // 引用两次 → 这一对的计数是 2
    refReminder(bridge.id, '其他目录的中转'),
  ]));
  await writeJson(['workspaces', 'programming-helper', 'sessions', `${dstNew.id}.json`], snapshotOf([
    refReminder(src.id, '源会话'),
  ]));
  await writeJson(['workspaces', 'programming-helper', 'sessions', `${dstOld.id}.json`], snapshotOf([]));
  await writeJson(['workspaces', 'programming-helper', 'sessions', `${bridge.id}.json`], snapshotOf([
    refReminder(src.id, '源会话'),
    refReminder(leaf.id, '其他目录的叶子'),
  ]));
  await writeJson(['workspaces', 'programming-helper', 'sessions', `${leaf.id}.json`], snapshotOf([]));
  await writeJson(['workspaces', 'programming-helper', 'sessions', `${proj.id}.json`], snapshotOf([
    refReminder(src.id, '源会话'),
  ]));
}

async function removeDataRoot() {
  // Windows 下后台刷新写缓存可能与首删竞态（ENOTEMPTY）：静置后重试一次。
  await fs.rm(dataRoot, { recursive: true, force: true }).catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 100));
  await fs.rm(dataRoot, { recursive: true, force: true });
}

/** 取看板列表接口会给出的那个主题簇，并走一遍 JSON（HTTP 响应体就是 JSON）。 */
async function fetchTopicGroup(scope) {
  resetRelationsMemo();
  const result = await getTopicGroups({ agentId: 'programming-helper', dataRoot, force: true, ...scope });
  assert.equal(result.groups.length, 1, 'the fixture forms exactly one topic');
  return JSON.parse(JSON.stringify(result.groups[0]));
}

before(async () => {
  dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'claw-topic-graph-contract-'));
  await buildFixture();
});

after(async () => {
  resetRelationsMemo();
  await removeDataRoot();
});

describe('topic list payload → conversation graph', () => {
  it('built from the real list payload for a directory, the graph shows every conversation of the topic, marks the board scope, and carries each reference with its repeat count', async () => {
    const model = buildTopicGraphModel(await fetchTopicGroup({ openDirectory: 'D:/a' }));

    assert.equal(model.ready, true, 'the front end recognises the server payload as graph-ready');
    // 节点 = 整个主题的全部对话，不只是看板范围内的
    assert.deepEqual(sorted(model.nodes.map((node) => node.id)), EVERY_CONVERSATION);
    // 范围标记 = 当前目录内的成员（同目录项目内的会话也算）
    assert.deepEqual(sorted(model.nodes.filter((node) => node.inScope).map((node) => node.id)), IN_DIRECTORY_A);
    // 范围外成员带着归属：前端据此标注「来自哪个目录」
    assert.deepEqual(sorted(model.nodes.filter((node) => !node.inScope).map((node) => [node.id, node.openDirectory])), OUTSIDE_DIRECTORY_A);
    // 「打开」要落到最新一代；所属工作空间决定能否打开
    assert.deepEqual(sorted(model.nodes.map((node) => [node.id, node.headSessionId])), LATEST_GENERATION);
    assert.ok(model.nodes.every((node) => node.agentId === 'programming-helper'));
    assert.equal(model.nodes.find((node) => node.id === 'wt-dst').generations, 2, 'generation count comes through for a renewed thread');
    // 边 = 成员之间的引用，方向是「引用方 → 被引用方」，重复引用累计次数
    assert.deepEqual(sorted(model.links.map((link) => [link.source, link.target, link.count])), REFERENCES);
  });

  it('under a project scope the board narrows to the project, but the graph still shows the whole topic with only the project marked in scope', async () => {
    const group = await fetchTopicGroup({ projectId: 'prj_1' });
    // 看板卡片口径（既有行为）：只剩项目内的成员
    assert.deepEqual(group.threads.map((thread) => thread.threadId), ['wt-proj']);

    const model = buildTopicGraphModel(group);
    assert.deepEqual(sorted(model.nodes.map((node) => node.id)), EVERY_CONVERSATION);
    assert.deepEqual(sorted(model.nodes.filter((node) => node.inScope).map((node) => node.id)), IN_PROJECT);
    assert.deepEqual(sorted(model.links.map((link) => [link.source, link.target, link.count])), REFERENCES);
  });

  it('the layout places every conversation inside the canvas and draws one connection per reference', async () => {
    const layout = layoutTopicGraph(buildTopicGraphModel(await fetchTopicGroup({ openDirectory: 'D:/a' })));
    const { nodeWidth, nodeHeight } = TOPIC_GRAPH_METRICS;
    assert.deepEqual(sorted(layout.nodes.map((node) => node.id)), EVERY_CONVERSATION);
    for (const node of layout.nodes) {
      assert.ok(Number.isFinite(node.x) && Number.isFinite(node.y), node.id + ' has a position');
      assert.ok(node.x >= 0 && node.y >= 0 && node.x + nodeWidth <= layout.width && node.y + nodeHeight <= layout.height, node.id + ' lies inside the canvas');
    }
    // 任意两个节点不重叠（否则对话标题互相遮挡）
    for (let i = 0; i < layout.nodes.length; i += 1) {
      for (let j = i + 1; j < layout.nodes.length; j += 1) {
        const a = layout.nodes[i];
        const b = layout.nodes[j];
        const overlaps = a.x < b.x + nodeWidth && b.x < a.x + nodeWidth && a.y < b.y + nodeHeight && b.y < a.y + nodeHeight;
        assert.equal(overlaps, false, a.id + ' overlaps ' + b.id);
      }
    }
    assert.deepEqual(sorted(layout.edges.map((edge) => [edge.source, edge.target])), sorted(REFERENCES.map(([source, target]) => [source, target])));
    for (const edge of layout.edges) assert.match(edge.path, /^M\d+(\.\d+)? \d+(\.\d+)? C/, edge.source + '→' + edge.target + ' has a drawable path');
  });
});
