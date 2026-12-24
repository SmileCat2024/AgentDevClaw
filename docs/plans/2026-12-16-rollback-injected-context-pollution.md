# 回退后注入行残留：根因、波及面与框架修复规格

- 日期：2026-12-16
- 状态：已由 [ADR-0074](../adr/0074-context-content-lifecycles-and-continuity-boundary.md) 接管（2026-12-16）——修复顺序改为先拆基座阶段、再前移 checkpoint 边界；本篇保留为根因与波及面记录
- 关联：[ADR-0035](../adr/0035-input-channel-decoupling.md)（回退动作与预填）、[ADR-0002](../adr/0002-session-continuity-as-transformation.md)（连续性三层模型）、[ADR-0028](../adr/0028-layering.md)（契约与语义归框架）

## 现象

一条用户消息随行携带了技能激活、会话 / 主题 / 文件引用等注入内容。运行时把对应的提醒行写进上下文之后，用户对该轮执行「回退到此轮」。回退后用户消息被移除，但本轮写入的提醒行（`[技能激活：…]`、引用提醒、时间感知等）仍留在上下文尾部。

后果有三层：

1. 模型看到一组没有对应用户消息的孤立指令与引用内容。
2. 用户重新发送（无论是否再挂同样的内容）时，新一轮会再写一组提醒行；挂同样内容时同一事实出现两遍。
3. 回退的直觉是「这一轮没发生过」，注入内容是这一轮的一部分，却留了下来。

## 根因

checkpoint 的上下文边界捕获在本轮注入**之后**。框架 `executeCall`（构建产物 `@agentdevjs/core/dist/chunk-T7G3FE4N.js`，当前安装版本 6296-6351 行）的顺序：

```ts
this._pendingInput = input;
if (activations && activations.length > 0) {
  await this.dispatchTurnActivations(activations, context);   // 技能激活行写入上下文
}
await this.hooksRegistry.executeVoid("CallStart", { input, context, ... }); // 各 feature 的提醒行写入上下文
...
preCallBoundary = context.captureBoundary();                   // 边界在注入之后才捕获
preCallRuntimeState = await this.captureRuntimeStateWithoutContext(this._callIndex - 1);
...
context.addUserMessage(finalInput, ...);
this.commitCallCheckpoint({ kind: "context-boundary", contextBoundary: preCallBoundary, runtimeState: preCallRuntimeState, ... });
```

`rollbackToCall(callIndex)` 执行 `context.truncateToBoundary(checkpoint.contextBoundary)`，截到的是注入之后、用户消息之前的位置，注入行因此全部保留。

运行态快照 `preCallRuntimeState` 同样在 CallStart 钩子之后捕获：feature 被本轮钩子置位的「已注入」标志以 `true` 进入快照，回退时原样恢复。这意味着只把边界前移还不够——如果某个 feature 的一次性注入被截掉，它的标志仍是「已注入」，不会再注。

插话路径顺序相同（同文件 5680-5692 行）：`dispatchTurnActivations` 与 `dispatchTurnMetadata` 先于 `captureInterjectionCheckpoint(qi.text, context)`，而后者的 `contextBoundary: context.captureBoundary()` 自然含注入行。

这是框架 checkpoint 契约的问题，不是 Claw 装配或某个 feature 的问题：边界位置由框架决定，所有 feature 的 CallStart 注入都被同一条顺序覆盖。

## 波及面

| 路径 | 是否受影响 | 说明 |
|---|---|---|
| `rollback_to_call`（回退到此轮） | 直接 | 边界含注入行，回退后孤立残留 |
| `compact_from_call`（从此处压缩） | 是 | pivot 定位在用户消息；提醒行在用户消息之前，落在「保留前缀」尾部：既不进摘要，也不随回退消失。另：压缩自行按消息形态推导分界而非使用 checkpoint 边界，D6 落地后该分界会与边界分叉——见 ADR-0074 D10 |
| 插话 checkpoint | 是 | 同序；回退到插话锚点同样残留 |
| 接续（trim） | 是 | trim 原样保留尾部截面，残留随截面进入下一代会话 |
| 接续（summary） | 间接 | 残留被摘要吸收，不单独可见；摘要内容会包含孤立注入的文字 |
| token 阈值自动接力 | 同接续 | 走同一条接续链路 |
| 页面显示 | 未见 | chips 从 user 行派生，孤立的提醒行不产生 chips；提醒行本身是否可见取决于系统行过滤规则，未实测 |
| 其他宿主 | 是 | DebugHub、ACP 等共用框架 checkpoint 语义 |

## 修复归属

归框架。边界位置是 checkpoint 的契约（ADR-0028：契约与语义归框架）。

宿主侧存在一个理论上的缓解：在 Claw 宿主包装 agent 实例的 `dispatchTurnActivations`，在派发前自行记录一个更早的边界，回退后再二次截断。不采用，理由：

- 只覆盖 Claw 宿主发起的回退，其他宿主照旧。
- 宿主复制了一份框架语义，框架一旦修正就变成双份且互相打架。
- 不解决一次性注入的问题：运行态快照仍在钩子之后捕获，标志不回退，被截掉的一次性内容不会重注。

## 框架修复规格

### 1. `executeCall`：边界与运行态一起前移

把 `preCallBoundary` 与 `preCallRuntimeState` 的捕获移到 `this._pendingInput = input;` 之后、`dispatchTurnActivations` 之前（初始化块之后，`_initialized` 已为 true）。checkpoint 由此成为真正的「调用前」快照：回退后上下文回到本轮任何注入发生之前，feature 状态回到本轮钩子置位之前。

两处必须一起移动。只移边界不移运行态，一次性注入的 feature 会被截掉内容且不再重注。

### 2. 插话路径：先捕获锚点，再派发

在插话消费循环里，对 `kind !== 'reminder'` 的插话先调用 `captureInterjectionCheckpoint(qi.text, context)`，拿到 `interjectionTurn` 与边界之后再派发 `capabilityActivations` 与 `metadata`，最后 `addUserMessage`。`captureInterjectionCheckpoint` 内部以 `this._callIndex` 为基准计算锚点序号与运行态，不依赖派发是否发生，顺序可安全调换。

### 3. 一次性 CallStart 注入的契约

边界前移后，CallStart 钩子注入的内容在回退后会被截掉。框架需明确一条契约并审计存量 feature：

- 每轮都该存在的内容（系统提示、项目说明、handoff 摘要）：feature 的 CallStart 注入必须**按轮幂等重注**，或其「已注入」标志参与 `captureState` / `restoreState`，使回退恢复到调用前状态后下一轮能重注。
- 只属于某一轮的内容（技能激活、引用提醒）：本轮就是全部生命周期，截掉即正确。

按已知信息，技能加载器按本轮 refs 派发、时间感知状态经会话快照持久化，两者都符合契约；其余 feature 需要逐个核对。

### 4. 框架回归

- 带激活与 CallStart 注入的轮次：回退后 `context.getAll()` 不含本轮注入行；再次 `onCall` 后重新注入且只有一份。
- 一次性注入的 feature：回退后下一轮重注。
- 插话锚点：回退到锚点后插话前派发的激活行与 metadata 提醒行不在上下文里。

## Claw 侧配套

框架落地后 Claw 无需改宿主与页面。需要做的只有两件事：

- 隔离实例手测一次「带技能与引用的轮次 → 回退 → 重发」，确认上下文无重复注入。
- 在 ADR-0035 的 2026-12-16 修订记录里补一句：回退对注入行的清理依赖框架 checkpoint 边界前移，落地前注入行会残留。

## 落地

决策与落地顺序见 ADR-0074（D6、D9、D10）：先拆基座阶段，再把 checkpoint 边界与运行态捕获前移到激活派发与 `CallStart` 之前；「从此处压缩」的分界同时收敛到同一个 checkpoint 边界锚点。框架源码仓库为相邻的 AgentDev，开发态经 junction 链接，框架构建后重启 Claw 生效。
