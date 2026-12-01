/**
 * 引用投放与对话键契约（ADR-0064 §2：编辑状态属于对话，不属于执行实例）。
 *
 * 声明的承诺：把会话引用 / 主题引用拖到左栏「尚未打开」的会话条目上后，
 * 用户打开那个会话时，引用必须出现在它的输入框上，并随下一条消息带出。
 * 线程对话接续换头后，挂在它上面的引用不能丢。
 *
 * 预期不依赖 key 的拼法：投放经真实 drop 委托，打开经导航真正使用的
 * selectEditableConversation（switchAgent / openConversationTarget 的同一
 * 入口），观察点是引用模块的读取面（peek / chipsHtml / buildTurnMetadata）。
 * 写入侧若用了与打开侧不同的推导，打开后读到的是空桶——这正是本文件要
 * 识别的缺陷：ADR-0064 只把读取侧换成对话键，投放侧仍写运行时组合键。
 *
 * 桩与合成事件见 helpers/reference-drag-stubs.js。
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { withP2EsmCase } from './helpers/p2-esm-case.js';
import { APP_CORE_DOMAIN, prepareEsmModules } from './p2-classic-hosts.js';
import {
  FakeNode, makeDocumentStub, dispatch, makeDataTransfer, makeSidebarItem, makeComposerCard,
} from './helpers/reference-drag-stubs.js';

const VISIT = 'public/src/modules/conversation-visit.js';

const KINDS = {
  session: {
    picker: 'public/src/modules/session-reference-picker.js',
    mime: 'application/x-claw-session-ref',
    // 被引用的会话 s-ref（与目标会话不同，避开自引用拦截）
    payload: { agentId: 'programming-helper', sessionId: 's-ref', title: '被引用会话' },
    stored: { agentId: 'programming-helper', sessionId: 's-ref', sessionType: 'main', title: '被引用会话' },
    peek: (m) => m.peekSessionReferences(),
    chips: (m) => m.sessionReferenceChipsHtml(),
    // 发送时取走的引用（随下一条 user-turn 的 metadata 带出）
    consume: (m) => m.consumeSessionReferences(),
    addToTarget: (m, entry, target) => m.addSessionReferenceToTarget(entry, target),
  },
  topic: {
    picker: 'public/src/modules/topic-reference-picker.js',
    mime: 'application/x-claw-topic-ref',
    payload: { agentId: 'programming-helper', topicId: 'relation_ref', title: '被引用主题' },
    stored: { agentId: 'programming-helper', topicId: 'relation_ref', title: '被引用主题' },
    peek: (m) => m.peekTopicReferences(),
    chips: (m) => m.topicReferenceChipsHtml(),
    consume: (m) => m.consumeTopicReferences(),
    addToTarget: (m, entry, target) => m.addTopicReferenceToTarget(entry, target),
  },
};

function classic(sandbox) {
  sandbox.loadSource('public/src/modules/action-dispatcher.js');
  prepareEsmModules(sandbox, APP_CORE_DOMAIN);
}

/** 往侧栏条目上投放一条引用（经 document 的 drop 委托，与真实拖拽同一入口）。 */
function dropReference(document, spec, item) {
  const drop = {
    target: item,
    dataTransfer: makeDataTransfer([spec.mime], { [spec.mime]: JSON.stringify(spec.payload) }),
    preventDefault() { this.defaulted = true; },
  };
  dispatch(document, 'drop', drop);
  assert.equal(drop.defaulted, true, '投放必须被引用模块认领');
}

for (const [kind, spec] of Object.entries(KINDS)) {
  describe(`${kind} reference dropped on a sidebar entry`, () => {
    it('is visible once the target thread conversation is opened (thread resolved from the thread index)', async () => {
      const document = makeDocumentStub();
      await withP2EsmCase({ classic, globals: { document, Node: FakeNode } }, async (c) => {
        const picker = await c.load(spec.picker);
        const ownership = await c.load(VISIT);
        // 页面正停在另一条对话上：读取侧走对话键，而不是运行时组合键
        ownership.selectEditableConversation({ agentId: 'programming-helper', sessionId: 's-1', threadId: 'wt-1' });
        // 运行中条目不带 data-thread-id：线程身份按会话查线程索引（与 switchAgent 同源）
        c.window.getThreadForSession = (agentId, sessionId) => (
          agentId === 'programming-helper' && sessionId === 's-9' ? { threadId: 'wt-9' } : null
        );
        dropReference(document, spec, makeSidebarItem({
          runtimeId: 'rt-9', agentId: 'programming-helper', sessionId: 's-9', title: '目标会话',
        }));

        // 仍停在原对话：引用不属于这里
        assert.deepEqual(spec.peek(picker), []);
        // 导航打开目标会话：入参与 switchAgent 打开线程对话时相同
        ownership.selectEditableConversation({ agentId: 'programming-helper', sessionId: 's-9', threadId: 'wt-9' });
        assert.deepEqual(spec.peek(picker), [spec.stored]);
        assert.match(spec.chips(picker), /被引用/);
        // 发送时取走的正是这条引用，取走后桶清空（发出即消费）
        assert.deepEqual(spec.consume(picker), [spec.stored]);
        assert.deepEqual(spec.peek(picker), []);
      });
    });

    it('is visible once the target independent session is opened', async () => {
      const document = makeDocumentStub();
      await withP2EsmCase({ classic, globals: { document, Node: FakeNode } }, async (c) => {
        const picker = await c.load(spec.picker);
        const ownership = await c.load(VISIT);
        c.window.getThreadForSession = () => null; // 不属于任何线程的独立 Session
        dropReference(document, spec, makeSidebarItem({
          runtimeId: 'rt-solo', agentId: 'programming-helper', sessionId: 's-solo', title: '独立会话',
        }));

        ownership.selectEditableConversation({ agentId: 'programming-helper', sessionId: 's-solo' });
        assert.deepEqual(spec.peek(picker), [spec.stored]);
        assert.deepEqual(spec.consume(picker), [spec.stored]);
      });
    });

    it('survives the target thread advancing to a successor session', async () => {
      const document = makeDocumentStub();
      await withP2EsmCase({ classic, globals: { document, Node: FakeNode } }, async (c) => {
        const picker = await c.load(spec.picker);
        const ownership = await c.load(VISIT);
        ownership.selectEditableConversation({ agentId: 'programming-helper', sessionId: 's-1', threadId: 'wt-1' });
        c.window.getThreadForSession = (agentId, sessionId) => (
          agentId === 'programming-helper' && sessionId === 's-old-head' ? { threadId: 'wt-9' } : null
        );
        // 投放时条目显示的是当时的 head
        dropReference(document, spec, makeSidebarItem({
          runtimeId: 'rt-old', agentId: 'programming-helper', sessionId: 's-old-head', title: '目标会话',
        }));

        // 接续已换头：同一对话的新一代 Session 被打开，引用仍在
        ownership.selectEditableConversation({ agentId: 'programming-helper', sessionId: 's-new-head', threadId: 'wt-9' });
        assert.deepEqual(spec.peek(picker), [spec.stored]);
      });
    });

    it('appears immediately when the target is the conversation already open', async () => {
      const document = makeDocumentStub();
      await withP2EsmCase({ classic, globals: { document, Node: FakeNode } }, async (c) => {
        const picker = await c.load(spec.picker);
        const ownership = await c.load(VISIT);
        ownership.selectEditableConversation({ agentId: 'programming-helper', sessionId: 's-9', threadId: 'wt-9' });
        c.window.getThreadForSession = (agentId, sessionId) => (
          agentId === 'programming-helper' && sessionId === 's-9' ? { threadId: 'wt-9' } : null
        );
        let previewRenders = 0;
        c.window._renderAttachmentPreview = () => { previewRenders += 1; };

        dropReference(document, spec, makeSidebarItem({
          runtimeId: 'rt-9', agentId: 'programming-helper', sessionId: 's-9', title: '目标会话',
        }));
        assert.deepEqual(spec.peek(picker), [spec.stored]);
        assert.match(spec.chips(picker), /被引用/);
        assert.ok(previewRenders >= 1, '附件预览必须被通知重渲染，pill 才会立即出现');
      });
    });

    it('still lands in the runtime bucket of a workspace without conversation visits', async () => {
      const document = makeDocumentStub();
      await withP2EsmCase({ classic, globals: { document, Node: FakeNode } }, async (c) => {
        const picker = await c.load(spec.picker);
        const ownership = await c.load(VISIT);
        const identity = await c.load('public/src/modules/identity.js');
        const orchestration = await c.load('public/src/modules/orchestration-state.js');
        dropReference(document, spec, makeSidebarItem({
          runtimeId: 'rt-coder', agentId: 'coder', sessionId: 's-coder', title: 'Coder 线程',
        }));

        // 尚未迁移的工作空间：打开不建立对话访问，读取侧回落到运行时绑定
        assert.equal(ownership.selectEditableConversation({ agentId: 'coder', sessionId: 's-coder', threadId: 'wt-coder' }), null);
        identity.setViewerSessionBinding('rt-coder', 's-coder');
        orchestration.setCurrentRuntimeAgentId('rt-coder');
        assert.deepEqual(spec.peek(picker), [spec.stored]);
      });
    });

    it('is refused when the entry carries no session identity', async () => {
      const document = makeDocumentStub();
      await withP2EsmCase({ classic, globals: { document, Node: FakeNode } }, async (c) => {
        const picker = await c.load(spec.picker);
        c.window.getThreadForSession = () => null;
        // 条目缺会话身份：不得往任何桶写（否则切到哪个会话都可能读到别人的引用）
        assert.equal(spec.addToTarget(picker, spec.payload, { runtimeId: 'rt-x', agentId: 'programming-helper', sessionId: '' }), false);
        assert.equal(spec.addToTarget(picker, spec.payload, { runtimeId: '', agentId: 'programming-helper', sessionId: 's-x' }), false);
        const ownership = await c.load(VISIT);
        ownership.selectEditableConversation({ agentId: 'programming-helper', sessionId: 's-x', threadId: 'wt-x' });
        assert.deepEqual(spec.peek(picker), []);
      });
    });
  });
}

describe('session reference dropped on its own sidebar entry', () => {
  it('is refused (a conversation cannot reference itself)', async () => {
    const document = makeDocumentStub();
    await withP2EsmCase({ classic, globals: { document, Node: FakeNode } }, async (c) => {
      const picker = await c.load(KINDS.session.picker);
      const ownership = await c.load(VISIT);
      c.window.getThreadForSession = () => null;
      const item = makeSidebarItem({ runtimeId: 'rt-9', agentId: 'programming-helper', sessionId: 's-9', title: '目标会话' });
      dropReference(document, KINDS.session, item); // 被引用会话是 s-ref，不是 s-9：应成功
      ownership.selectEditableConversation({ agentId: 'programming-helper', sessionId: 's-9' });
      assert.equal(picker.peekSessionReferences().length, 1);

      // 被引用会话就是目标条目自身：拒绝，且桶不增长
      assert.equal(picker.addSessionReferenceToTarget(
        { agentId: 'programming-helper', sessionId: 's-9' },
        { runtimeId: 'rt-9', agentId: 'programming-helper', sessionId: 's-9', title: '目标会话' },
      ), false);
      assert.equal(picker.peekSessionReferences().length, 1);
    });
  });
});

describe('reference dropped on the composer card', () => {
  it('attaches to the open conversation and focuses the textarea (unchanged path)', async () => {
    const document = makeDocumentStub();
    await withP2EsmCase({ classic, globals: { document, Node: FakeNode } }, async (c) => {
      const picker = await c.load(KINDS.session.picker);
      const ownership = await c.load(VISIT);
      ownership.selectEditableConversation({ agentId: 'programming-helper', sessionId: 's-1', threadId: 'wt-1' });
      const { card, textarea } = makeComposerCard();
      const drop = {
        target: card,
        dataTransfer: makeDataTransfer([KINDS.session.mime], {
          [KINDS.session.mime]: JSON.stringify(KINDS.session.payload),
        }),
        preventDefault() { this.defaulted = true; },
      };
      dispatch(document, 'drop', drop);
      assert.equal(drop.defaulted, true);
      assert.deepEqual(picker.peekSessionReferences(), [KINDS.session.stored]);
      assert.equal(textarea._focused, true);
    });
  });
});
