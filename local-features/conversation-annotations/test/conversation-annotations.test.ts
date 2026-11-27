/**
 * ConversationAnnotationsFeature 测试：
 * - 快照契约：captureState 形状 / fresh 替换 / rollback 合并（cutoff 语义）
 * - 请求面：list / create（校验 + 幂等）/ remove / unknown
 * - 框架插话检查点回退：保留较早插话上的标注，而不是按整数执行轮次截断
 * - declareContinuity 包装：continuity 字段写入 / 剥离 / 合并语义不受影响
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Agent } from '@agentdevjs/core';
import {
  ConversationAnnotationsFeatureInner,
  ConversationAnnotationsFeature,
  CONTINUITY_FIELD_KEY,
} from '../src/index.js';
import type { AnnotationChannelClient, AnnotationRecord, ConversationAnnotationsConfig } from '../src/index.js';

class FakeChannelClient implements AnnotationChannelClient {
  events: Array<{ eventType: string; data: unknown }> = [];
  declarations: unknown[] = [];
  failPublish = false;

  async declareChannel(meta: { title?: string; description?: string; presentation?: unknown }): Promise<unknown> {
    this.declarations.push(meta);
    return { ok: true };
  }

  async publishEvent(eventType: string, data: unknown): Promise<unknown> {
    if (this.failPublish) throw new Error('publish failed');
    this.events.push({ eventType, data });
    return { ok: true };
  }
}

function makeFeature(overrides: Pick<ConversationAnnotationsConfig, 'getContext'> = {}) {
  const client = new FakeChannelClient();
  const feature = new ConversationAnnotationsFeatureInner({
    agentId: 'ph', sessionId: 's1', serverOrigin: 'http://127.0.0.1:1420', client, ...overrides,
  });
  return { client, feature };
}

/** 经 onHostRequest create 建标注（走真实校验路径）。 */
async function createVia(feature: ConversationAnnotationsFeatureInner, over: Partial<AnnotationRecord> = {}) {
  const result = await feature.onHostRequest('create', {
    turn: 1, role: 'user', quote: '重点内容', occurrence: 0, ...over,
  });
  assert.equal(result.ok, true, `create failed: ${JSON.stringify(result)}`);
  return result.annotation as AnnotationRecord;
}

describe('快照契约', () => {
  it('captureState 返回副本，修改返回值不影响内部状态', async () => {
    const { feature } = makeFeature();
    await createVia(feature, { quote: '原文' });
    const snapshot = feature.captureState();
    assert.equal(snapshot.annotations.length, 1);
    snapshot.annotations.pop();
    const again = feature.captureState() as { annotations: AnnotationRecord[] };
    assert.equal(again.annotations.length, 1);
  });

  it('fresh 实例 restoreState 整体替换：call 进行中的标注（turn > lastCallIndex）不丢', async () => {
    const { feature } = makeFeature();
    await feature.restoreState({
      annotations: [
        { id: 'a1', turn: 5, role: 'assistant', quote: '结论', occurrence: 0, createdAt: 100 },
        { id: 'a2', turn: 9, role: 'assistant', quote: '流式中标注', occurrence: 1, createdAt: 200 },
      ],
      lastCallIndex: 8,
    });
    const list = await feature.onHostRequest('list', {});
    assert.equal(list.ok, true);
    assert.equal((list.annotations as AnnotationRecord[]).length, 2);
    assert.equal(list.annotations[1].turn, 9, 'turn > lastCallIndex 的标注在 fresh 替换下必须保留');
  });

  it('restoreState 防御：null / 非法条目过滤 / 不合法 lastCallIndex 视为未知', async () => {
    const { feature } = makeFeature();
    await feature.restoreState(null as never);
    await feature.restoreState({ annotations: [{ junk: true }, 'x'] });
    const list = await feature.onHostRequest('list', {});
    assert.equal((list.annotations as AnnotationRecord[]).length, 0);
  });

  it('rollback 合并：后创建的标注锚定幸存消息则保留（turn ≤ cutoff 并集）', async () => {
    const { feature } = makeFeature();
    // 模拟真实序列：会话恢复（fresh）→ 第 9 轮时标注第 5 轮内容 → 回退到第 7 轮后。
    const checkpointState = {
      annotations: [
        { id: 'old1', turn: 4, role: 'user', quote: '早期需求', occurrence: 0, createdAt: 1 },
        { id: 'old2', turn: 6, role: 'assistant', quote: '中期结论', occurrence: 0, createdAt: 2 },
      ],
      lastCallIndex: 8,
    };
    await feature.restoreState(checkpointState as never);
    const late = await createVia(feature, { turn: 5, role: 'assistant', quote: '第9轮才标注的第5轮内容' });
    assert.equal(late.turn, 5);
    // 回退到 checkpoint 8（幸存边界 turn ≤ 7）。
    await feature.restoreState(checkpointState as never);
    const list = await feature.onHostRequest('list', {});
    const turns = (list.annotations as AnnotationRecord[]).map((a) => `${a.id}:${a.turn}`).sort();
    // turn 5 的后期标注保留；快照内的 4 / 6 保留。
    assert.deepEqual(turns, [`${late.id}:5`, 'old1:4', 'old2:6']);
  });

  it('rollback 合并：turn > cutoff 的标注随消息删除', async () => {
    const { feature } = makeFeature();
    await feature.restoreState({
      annotations: [
        { id: 'keep', turn: 3, role: 'user', quote: '保留', occurrence: 0, createdAt: 1 },
      ],
      lastCallIndex: 10,
    });
    await createVia(feature, { turn: 9, role: 'assistant', quote: '第9轮标注' });
    await createVia(feature, { turn: 5, role: 'assistant', quote: '第9轮标注第5轮内容' });
    // 回退到 checkpoint 6（幸存边界 turn ≤ 5）。
    await feature.restoreState({
      annotations: [{ id: 'keep', turn: 3, role: 'user', quote: '保留', occurrence: 0, createdAt: 1 }],
      lastCallIndex: 5,
    });
    const list = await feature.onHostRequest('list', {});
    const turns = (list.annotations as AnnotationRecord[]).map((a) => a.turn).sort((a, b) => a - b);
    assert.deepEqual(turns, [3, 5], 'turn 9 消失、turn 5 保留');
  });

  it('连续回退单调收缩：回退到 7 后再回退到 3，turn 5 标注最终消失', async () => {
    const { feature } = makeFeature();
    await feature.restoreState({ annotations: [], lastCallIndex: 10 });
    await createVia(feature, { turn: 5, role: 'user', quote: '幸存一会' });
    await feature.restoreState({ annotations: [], lastCallIndex: 7 });
    let list = await feature.onHostRequest('list', {});
    assert.equal((list.annotations as AnnotationRecord[]).length, 1, '回退到 7：turn 5 仍在');
    await feature.restoreState({ annotations: [], lastCallIndex: 3 });
    list = await feature.onHostRequest('list', {});
    assert.equal((list.annotations as AnnotationRecord[]).length, 0, '回退到 3：turn 5 随消息消失');
  });

  it('legacy 快照（无 lastCallIndex）：保守并集不过滤', async () => {
    const { feature } = makeFeature();
    await feature.restoreState({ annotations: [], lastCallIndex: 10 });
    await createVia(feature, { turn: 8, role: 'user', quote: '无法判断边界时不丢' });
    await feature.restoreState({ annotations: [
      { id: 'legacy', turn: 2, role: 'user', quote: '旧标注', occurrence: 0, createdAt: 1 },
    ] });
    const list = await feature.onHostRequest('list', {});
    assert.equal((list.annotations as AnnotationRecord[]).length, 2);
  });

  it('未 hydrate 的实例直接 create 后，rollback 合并按 live 语义执行', async () => {
    const { feature } = makeFeature();
    // 未经过任何 restoreState 的全新会话：直接标注后回滚。
    await createVia(feature, { turn: 2, role: 'user', quote: '直接标注' });
    await feature.restoreState({ annotations: [], lastCallIndex: 1 });
    const list = await feature.onHostRequest('list', {});
    assert.equal((list.annotations as AnnotationRecord[]).length, 0, 'turn 2 > cutoff 1，随消息删除');
  });
});

describe('请求面', () => {
  it('插话的轮次可以标注，重开后保留原始轮次，不与整数轮次合并', async () => {
    const { feature } = makeFeature();
    const initial = await createVia(feature, { turn: 84 });
    const interjection = await createVia(feature, { turn: 84.5 });
    assert.notEqual(interjection.id, initial.id);
    assert.equal(interjection.turn, 84.5);

    const reopened = makeFeature().feature;
    await reopened.restoreState(JSON.parse(JSON.stringify(feature.captureState())), { origin: { kind: 'session-revive' } });
    const { annotations } = await reopened.onHostRequest('list', {});
    assert.deepEqual(new Map((annotations as AnnotationRecord[]).map(a => [a.id, a.turn])),
      new Map([[initial.id, 84], [interjection.id, 84.5]]));
  });

  it('create 校验：turn / role / quote / occurrence 逐项拒绝', async () => {
    const { feature } = makeFeature();
    const bad = [
      { turn: -1 }, { turn: NaN }, { turn: Infinity }, { turn: '3' },
      { role: 'system' }, { role: 'tool' },
      { quote: '' }, { quote: '   ' }, { quote: 42 },
      { occurrence: -1 }, { occurrence: 0.5 },
    ];
    for (const over of bad) {
      const result = await feature.onHostRequest('create', {
        turn: 1, role: 'user', quote: 'q', occurrence: 0, ...over,
      });
      assert.equal(result.ok, false, `expected rejection for ${JSON.stringify(over)}`);
      assert.equal(result.code, 'invalid_payload');
    }
  });

  it('create 幂等：同锚位返回已有条目（duplicate: true），不重复入账、不发事件', async () => {
    const { client, feature } = makeFeature();
    const first = await createVia(feature);
    const second = await feature.onHostRequest('create', {
      turn: first.turn, role: first.role, quote: first.quote, occurrence: first.occurrence,
    });
    assert.equal(second.ok, true);
    assert.equal(second.duplicate, true);
    assert.equal((second.annotation as AnnotationRecord).id, first.id);
    const list = await feature.onHostRequest('list', {});
    assert.equal((list.annotations as AnnotationRecord[]).length, 1);
    assert.equal(client.events.length, 1, '幂等命中不发 created 事件');
  });

  it('create 成功发布 created 事件；发布失败静默不影响入账', async () => {
    const { client, feature } = makeFeature();
    const record = await createVia(feature, { quote: '事件内容' });
    assert.deepEqual(client.events, [{ eventType: 'created', data: { ...record } }]);
    client.failPublish = true;
    const silent = await createVia(feature, { quote: '静默发布失败' });
    assert.equal(silent.id.length > 0, true);
    const list = await feature.onHostRequest('list', {});
    assert.equal((list.annotations as AnnotationRecord[]).length, 2);
  });

  it('create supersedeIds：重叠合并原子替换——删被并入条目、入账并集、removed/created 事件齐发', async () => {
    const { client, feature } = makeFeature();
    const a = await createVia(feature, { quote: '重点' });
    const b = await createVia(feature, { quote: '其他轮' });
    client.events.length = 0;
    const merged = await feature.onHostRequest('create', {
      turn: a.turn, role: a.role, quote: '重点内容扩展', occurrence: a.occurrence,
      supersedeIds: [a.id, b.id],
    });
    assert.equal(merged.ok, true);
    const mergedId = (merged.annotation as AnnotationRecord).id;
    const list = await feature.onHostRequest('list', {});
    const ids = (list.annotations as AnnotationRecord[]).map((x) => x.id).sort();
    assert.deepEqual(ids, [mergedId], 'a / b 被并集条目替换');
    const types = client.events.map((e) => `${e.eventType}:${(e.data as { id?: string }).id ?? ''}`);
    assert.ok(types.includes(`removed:${a.id}`), `removed a 缺失: ${JSON.stringify(types)}`);
    assert.ok(types.includes(`removed:${b.id}`), `removed b 缺失: ${JSON.stringify(types)}`);
    assert.ok(types.includes(`created:${mergedId}`), `created merged 缺失: ${JSON.stringify(types)}`);
  });

  it('create supersedeIds：幂等命中时清理其他被并入条目，不误删命中条目自身', async () => {
    const { feature } = makeFeature();
    const a = await createVia(feature, { quote: '重点' });
    const b = await createVia(feature, { quote: '重点内容' });
    const result = await feature.onHostRequest('create', {
      turn: b.turn, role: b.role, quote: b.quote, occurrence: b.occurrence,
      supersedeIds: [a.id, b.id],
    });
    assert.equal(result.ok, true);
    assert.equal(result.duplicate, true);
    assert.equal((result.annotation as AnnotationRecord).id, b.id);
    const list = await feature.onHostRequest('list', {});
    const ids = (list.annotations as AnnotationRecord[]).map((x) => x.id);
    assert.deepEqual(ids, [b.id], 'a 并入清理，b 幂等命中保留');
  });

  it('create supersedeIds：未知 id 静默忽略，不影响入账；非法元素过滤', async () => {
    const { client, feature } = makeFeature();
    const merged = await feature.onHostRequest('create', {
      turn: 1, role: 'user', quote: '重点', occurrence: 0,
      supersedeIds: ['nope', 42, null, ''],
    });
    assert.equal(merged.ok, true);
    const list = await feature.onHostRequest('list', {});
    assert.equal((list.annotations as AnnotationRecord[]).length, 1);
    const types = client.events.map((e) => e.eventType);
    assert.deepEqual(types, ['created'], '未知 id 不产生 removed 事件');
  });

  it('remove：不存在返回 annotation_not_found；存在删除并发布 removed 事件', async () => {
    const { client, feature } = makeFeature();
    const missing = await feature.onHostRequest('remove', { id: 'nope' });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'annotation_not_found');
    const record = await createVia(feature);
    const removed = await feature.onHostRequest('remove', { id: record.id });
    assert.equal(removed.ok, true);
    assert.deepEqual(client.events.at(-1), { eventType: 'removed', data: { id: record.id } });
    const list = await feature.onHostRequest('list', {});
    assert.equal((list.annotations as AnnotationRecord[]).length, 0);
  });

  it('unknown requestType 返回 operation_unavailable', async () => {
    const { feature } = makeFeature();
    const result = await feature.onHostRequest('update', {});
    assert.equal(result.ok, false);
    assert.equal(result.code, 'operation_unavailable');
  });
});

describe('轮次边界跟踪', () => {
  it('回退到第二次插话：只删除该次插话上的标注，保留第一次插话上的标注', async () => {
    const agent = new Agent({ llm: { async chat() { return { content: 'reply' }; } } });
    const { feature } = makeFeature({ getContext: () => agent.getContext() });
    agent.use(feature);
    await agent.onCall('轮首');
    const context = agent.getContext();
    const first = await agent.captureInterjectionCheckpoint('第一次插话', context);
    context.addUserMessage('第一次插话', first);
    const second = await agent.captureInterjectionCheckpoint('第二次插话', context);
    context.addUserMessage('第二次插话', second);
    // 在两个检查点都已存在后才加标注，不能靠检查点里已有的标注碰巧保留。
    const keep = await createVia(feature, { turn: first, quote: '第一次插话' });
    await createVia(feature, { turn: second, quote: '第二次插话' });
    await agent.rollbackToCall(second);
    assert.deepEqual(agent.getContext().getAll().filter(m => m.role === 'user').map(m => m.content),
      ['轮首', '第一次插话']);
    assert.deepEqual((await feature.onHostRequest('list', {})).annotations, [keep]);
    await agent.rollbackToCall(first);
    assert.deepEqual((await feature.onHostRequest('list', {})).annotations, []);
  });

});

describe('declareContinuity 包装', () => {
  function makeWrapped() {
    const client = new FakeChannelClient();
    const feature = new ConversationAnnotationsFeature({
      agentId: 'ph', sessionId: 's1', serverOrigin: 'http://127.0.0.1:1420', client,
    });
    return { client, feature };
  }

  it('captureState 携带 continuity 字段；restoreState 剥离后正常替换', async () => {
    const { feature } = makeWrapped();
    const snapshot = feature.captureState() as Record<string, unknown>;
    assert.ok(CONTINUITY_FIELD_KEY in snapshot, 'continuity 描述符随快照导出');
    const result = await feature.onHostRequest('create', { turn: 1, role: 'user', quote: '包装后可用', occurrence: 0 });
    assert.equal(result.ok, true);
    // 新实例恢复（带 continuity 字段的完整快照）。
    const { feature: next } = makeWrapped();
    await next.restoreState(feature.captureState() as never);
    const list = await next.onHostRequest('list', {});
    assert.equal((list.annotations as AnnotationRecord[]).length, 1);
  });

  it('包装类 rollback 合并语义与 Inner 一致', async () => {
    const { feature } = makeWrapped();
    await feature.restoreState({ annotations: [], lastCallIndex: 10 } as never);
    await feature.onHostRequest('create', { turn: 5, role: 'user', quote: '幸存', occurrence: 0 });
    await feature.onHostRequest('create', { turn: 9, role: 'user', quote: '消亡', occurrence: 0 });
    await feature.restoreState({ annotations: [], lastCallIndex: 6 } as never);
    const list = await feature.onHostRequest('list', {});
    const turns = (list.annotations as AnnotationRecord[]).map((a) => a.turn);
    assert.deepEqual(turns.sort((a, b) => a - b), [5]);
  });
});

describe('summary 系接续导入（dormant 降级）', () => {
  function makeWrapped() {
    const client = new FakeChannelClient();
    const feature = new ConversationAnnotationsFeature({
      agentId: 'ph', sessionId: 's1', serverOrigin: 'http://127.0.0.1:1420', client,
    });
    return { client, feature };
  }

  /** 前身会话（编号空间 0..12）的标注快照。 */
  const predecessorState = {
    annotations: [
      { id: 'old-1', turn: 3, role: 'assistant', quote: '旧会话结论', occurrence: 0, createdAt: 10 },
      { id: 'old-2', turn: 8, role: 'user', quote: '旧会话需求', occurrence: 0, createdAt: 20 },
    ],
    lastCallIndex: 12,
  };

  async function listRecords(feature: ConversationAnnotationsFeatureInner): Promise<AnnotationRecord[]> {
    const list = await feature.onHostRequest('list', {});
    assert.equal(list.ok, true);
    return list.annotations as AnnotationRecord[];
  }

  it('summarized handoff 导入：条目降级 dormant + originSession，lastCallIndex 不采纳', async () => {
    const { feature } = makeFeature();
    await feature.restoreState(predecessorState as never, {
      origin: { kind: 'continuity-import', sourceSessionId: 's-old', mode: 'summarized-nine-section' },
    });
    const records = await listRecords(feature);
    assert.equal(records.length, 2);
    assert.ok(records.every((r) => r.dormant === true), 'summary 重编号：全部降级 dormant');
    assert.ok(records.every((r) => r.originSession === 's-old'), '携带来源会话 id');
    const snapshot = feature.captureState();
    assert.ok(snapshot.annotations.every((r) => r.dormant === true && r.originSession === 's-old'),
      '标记随 captureState 持久化');
    assert.equal(snapshot.lastMessageTurn, undefined, '前身快照不提供本会话的消息边界');
  });

  it('trim handoff 导入：保持 live（编号空间连续）', async () => {
    const { feature } = makeFeature();
    await feature.restoreState(predecessorState as never, {
      origin: { kind: 'continuity-import', sourceSessionId: 's-old', mode: 'trim-transcript' },
    });
    const records = await listRecords(feature);
    assert.equal(records.length, 2);
    assert.ok(records.every((r) => r.dormant === undefined), 'trim 保留原 turn：不打标');
  });

  it('branch-import：保持 live', async () => {
    const { feature } = makeFeature();
    await feature.restoreState(predecessorState as never, {
      origin: { kind: 'branch-import', sourceSessionId: 's-old', mode: 'branch' },
    });
    const records = await listRecords(feature);
    assert.ok(records.every((r) => r.dormant === undefined), '分支继承前缀 transcript：不打标');
  });

  it('未知形态与缺省 mode 的 continuity-import：按重编号防御处理（宁可 dormant 不碰撞）', async () => {
    for (const origin of [
      { kind: 'continuity-import', sourceSessionId: 's-old', mode: 'future-unknown-form' },
      { kind: 'continuity-import', sourceSessionId: 's-old' },
    ]) {
      const { feature } = makeFeature();
      await feature.restoreState(predecessorState as never, { origin });
      const records = await listRecords(feature);
      assert.ok(records.every((r) => r.dormant === true),
        `未知形态必须防御降级：${JSON.stringify(origin)}`);
    }
  });

  it('会话恢复（session-revive）：不打新标，已有 dormant 字段原样保留', async () => {
    const { feature } = makeFeature();
    // 接续会话自身的快照：一条 live（本会话新建）+ 一条 dormant（此前 summary 导入）。
    await feature.restoreState({
      annotations: [
        { id: 'live-1', turn: 2, role: 'assistant', quote: '本会话标注', occurrence: 0, createdAt: 5 },
        { id: 'dorm-1', turn: 3, role: 'assistant', quote: '前身标注', occurrence: 0, createdAt: 1, dormant: true, originSession: 's-old' },
      ],
      lastCallIndex: 2,
    } as never, { origin: { kind: 'session-revive' } });
    const records = await listRecords(feature);
    assert.equal(records.length, 2);
    assert.equal(records.find((r) => r.id === 'live-1')?.dormant, undefined, 'live 不误标');
    assert.equal(records.find((r) => r.id === 'dorm-1')?.dormant, true, 'dormant 字段保留');
    assert.equal(records.find((r) => r.id === 'dorm-1')?.originSession, 's-old');
  });

  it('rollback 合并：dormant 豁免 cutoff 过滤；live 标注仍受边界约束', async () => {
    const { feature } = makeFeature();
    await feature.restoreState(predecessorState as never, {
      origin: { kind: 'continuity-import', sourceSessionId: 's-old', mode: 'summarized-nine-section' },
    });
    // 新会话回退到 checkpoint 3：dormant turn 8 > 3 仍保留（编号空间不同，只能显式删除）。
    await feature.restoreState({ annotations: [], lastCallIndex: 3 } as never);
    assert.equal((await listRecords(feature)).length, 2, 'dormant 不受 cutoff 影响');
    // live 标注照常随消息回退消失。
    await createVia(feature, { turn: 5, role: 'user', quote: '流式中标注' });
    await feature.restoreState({ annotations: [], lastCallIndex: 3 } as never);
    const records = await listRecords(feature);
    assert.equal(records.length, 2, 'turn 5 live 标注随回退消失，两条 dormant 留存');
    assert.ok(records.every((r) => r.dormant === true));
  });

  it('create 幂等不命中 dormant：同数字 turn 是编号巧合，不吞新标注', async () => {
    const { feature } = makeFeature();
    await feature.restoreState(predecessorState as never, {
      origin: { kind: 'continuity-import', sourceSessionId: 's-old', mode: 'summarized-nine-section' },
    });
    // 新会话第 3 轮恰好出现相同文本：同锚位 create 不得被 dormant 条目幂等吞掉。
    const created = await feature.onHostRequest('create', {
      turn: 3, role: 'assistant', quote: '旧会话结论', occurrence: 0,
    });
    assert.equal(created.ok, true);
    assert.notEqual(created.duplicate, true, 'dormant 不参与幂等匹配');
    const records = await listRecords(feature);
    assert.equal(records.length, 3, '新旧并存');
    assert.equal(records.filter((r) => r.dormant === true).length, 2);
    assert.equal(records.filter((r) => r.dormant === undefined).length, 1);
  });

  it('declareContinuity 包装 onInitiate 重放：dormant 标记与豁免语义不被洗掉', async () => {
    const { feature } = makeWrapped();
    await feature.restoreState(predecessorState as never, {
      origin: { kind: 'continuity-import', sourceSessionId: 's-old', mode: 'summarized-nine-section' },
    });
    // 首个 CallStart 前框架触发 onInitiate 缓冲区重放；不能把接续当作回退。
    // （declareContinuity 的返回类型未声明运行时新增的 onInitiate，按结构断言调用。）
    await (feature as unknown as { onInitiate(ctx: unknown): Promise<void> }).onInitiate({});
    const list = await feature.onHostRequest('list', {});
    const records = list.annotations as AnnotationRecord[];
    assert.equal(records.length, 2, '重放后 dormant 存活');
    assert.ok(records.every((r) => r.dormant === true && r.originSession === 's-old'));
    assert.equal(feature.captureState().lastMessageTurn, undefined, '重放不重新采纳旧编号空间边界');
  });
});
