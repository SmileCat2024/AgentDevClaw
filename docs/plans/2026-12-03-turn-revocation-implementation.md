# 轮次继续权撤销：实施计划（ADR-0066 第一阶段）

日期：2026-12-03

依据：[ADR-0066](../adr/0066-turn-authority-revocation-lifecycle.md)。本计划把该篇的决策 1–4 写成可直接执行的改动；决策 5（工具终止声明）与决策 6 中决策类钩子的预算不在本阶段。行号是写作时的位置，以实际代码为准。

## 范围

两个仓库，先后两个工作项：

- **工作项 A（AgentDev）**：core 的继续权与两个生命周期位置、后台接入的归属与唤醒门禁、Viewer 的输入字段透传、Shell 的配置与收口终止。
- **工作项 B（AgentDevClaw）**：仲裁器接入撤销原语、提醒归属字段的转发与准入门禁、Coder 工单取消的原因申报、Coder 装配开启、前端生命周期文案。

不在范围：工具终止声明（协作式 / 原子式）、决策类钩子预算、把循环内的打断异常改成结局字段、挂起态的停止行为（沿用 ADR-0065 现状）、工单结算规则。

## 术语

- **整轮**：宿主的一个 envelope，有唯一 `turnId`；无仲裁器时一次获准的框架调用就是一轮。
- **执行段**：框架的一次 `onCall`。
- **继续权**：一轮一个对象，回答「这一轮是否还允许继续」，只能从有到无。
- **接手**：继续权被撤销那一刻的通知；**收口**：整轮完全退卷后的通知。

---

## 工作项 A：AgentDev

### A1. 新文件 `packages/core/src/core/turn-authority.ts`

```ts
/** 收口钩子的默认等待预算（毫秒）。 */
export const TURN_SETTLED_HOOK_BUDGET_DEFAULT_MS = 2000;

/** 一次撤销的事实记录。 */
export interface TurnRevocation {
  readonly turnId: string;
  /** 首次撤销时申报的原因；未申报为 null。框架不解释该值。 */
  readonly cause: string | null;
  readonly revokedAt: number;
  /** 撤销时是否有执行段正在运行。 */
  readonly callActive: boolean;
}

/**
 * 轮次继续权（ADR-0066 决策 1）：一轮一张，只能从「有」到「无」。
 * 它是「本轮是否被打断」的唯一持有者：执行段的中止信号、Feature 的接手与收口通知、
 * 后台工作的唤醒门禁都从它派生，其他层不得另行维护打断标志。
 */
export class TurnAuthority {
  readonly turnId: string;
  private _revocation: TurnRevocation | null = null;

  constructor(turnId: string) { this.turnId = turnId; }

  get revoked(): boolean { return this._revocation !== null; }
  get revocation(): TurnRevocation | null { return this._revocation; }

  /** 首次调用翻转并返回撤销记录；已撤销返回 null（原因以首次为准，不被覆盖）。 */
  revoke(cause: string | null, callActive: boolean): TurnRevocation | null {
    if (this._revocation) return null;
    this._revocation = { turnId: this.turnId, cause, revokedAt: Date.now(), callActive };
    return this._revocation;
  }
}

/** 对外只读视图：宿主与测试读取继续权状态，不能经它撤销。 */
export type TurnAuthorityView = Readonly<Pick<TurnAuthority, 'turnId' | 'revoked' | 'revocation'>>;
```

### A2. `packages/core/src/core/agent.ts`

**字段**（放在 `_interruptCause` 附近）：

```ts
private _turnAuthority: TurnAuthority | null = null;
/** 由宿主经 beginExecutionTurn 开启的轮为 true；无宿主时一次调用自发的轮为 false。 */
private _turnExplicit = false;
/** 进程内撤销记忆：唤醒门禁要识别迟到的提醒，所以收口后仍保留。条目很小，不设上限。 */
private readonly _revokedTurns = new Map<string, TurnRevocation>();
/** 已撤销、但在收口前被另一轮的继续权覆盖的轮：由 finishExecutionTurn 按轮号取出收口，保证接手与收口成对。 */
private readonly _displacedAuthorities = new Map<string, TurnAuthority>();
private readonly _turnRevokedListeners = new Set<(revocation: TurnRevocation) => void>();
private readonly _turnSettledHookBudgetMs: number;
```

构造函数读取 `this.config.turnSettledHookBudgetMs`（正有限数），否则取 `TURN_SETTLED_HOOK_BUDGET_DEFAULT_MS`。

**整轮起止**（替换现有 `beginExecutionTurn` / `finishExecutionTurn`，约 L236）：

```ts
/** A host that runs multiple segments must publish the enclosing turn's lifecycle. */
beginExecutionTurn(turnId: string): void {
  const existing = this._turnAuthority;
  // 另一轮已撤销却尚未收口的继续权：移入待收口表，由该轮的 finishExecutionTurn 收口。
  if (existing && existing.turnId !== turnId && existing.revoked) {
    this._displacedAuthorities.set(existing.turnId, existing);
  }
  // 同一轮在获准前已被撤销（段前停止）：保留已撤销的继续权，不被新权覆盖。
  if (!(existing?.turnId === turnId && existing.revoked)) {
    this._turnAuthority = new TurnAuthority(turnId);
  }
  this._turnExplicit = true;
  this.executionStatus.beginTurn(turnId);
}

/**
 * 整轮收口（ADR-0066）：先发布整轮终态，再在预算内等待收口钩子。
 * 继续权仍由本轮持有，或已撤销后被另一轮覆盖（在待收口表中），都在此收口；每轮至多一次。
 * 从未开启的轮无事务可收。
 */
async finishExecutionTurn(turnId: string, outcome: CallOutcome): Promise<void> {
  const current = this._turnAuthority?.turnId === turnId;
  const authority = current ? this._turnAuthority : this._displacedAuthorities.get(turnId) ?? null;
  if (current) {
    this._turnAuthority = null;
    this._turnExplicit = false;
  }
  this._displacedAuthorities.delete(turnId);
  this.executionStatus.finishTurn(turnId, outcome);
  if (authority) await this._settleTurn(authority, outcome);
}
```

**查询与订阅**（紧随其后）：

```ts
/** 当前持有继续权的轮次；无活动轮返回 null。后台接入在登记工作时读取。 */
getExecutionTurnId(): string | null { return this._turnAuthority?.turnId ?? null; }

getExecutionTurnAuthority(): TurnAuthorityView | null { return this._turnAuthority; }

/** 该轮是否曾被撤销。收口后仍为 true，用于拒绝迟到的提醒。 */
isExecutionTurnRevoked(turnId: string): boolean { return this._revokedTurns.has(turnId); }

/** 订阅轮次继续权撤销；返回 identity-safe 注销器。监听器在接手钩子之前同步运行。 */
onExecutionTurnRevoked(listener: (revocation: TurnRevocation) => void): () => void {
  this._turnRevokedListeners.add(listener);
  return () => this._turnRevokedListeners.delete(listener);
}
```

**撤销原语**：

```ts
/**
 * 撤销一轮的继续权（ADR-0066）。幂等：每轮只有首次调用生效。
 * 顺序固定：翻转 → 通知宿主内监听器 → 推送接手钩子（只跑同步部分，不等待）→ 升起中止信号。
 * 整轮尚未开启（段前）时先建权再撤销，使接手在段前与段间同样可见。
 * 无托管时一轮就是当前调用，框架用的是自发轮号；宿主按自己的轮号寻址同一时刻唯一的活动轮，视为命中。
 * 返回撤销记录（轮号取继续权自身的）；另一托管轮持有继续权或本轮已撤销时返回 null。
 */
revokeExecutionTurn(turnId: string, cause?: string | null): TurnRevocation | null {
  if (this._turnAuthority && this._turnAuthority.turnId !== turnId && this._turnExplicit) return null;
  const authority = this._turnAuthority ?? new TurnAuthority(turnId);
  this._turnAuthority = authority;
  const authorityId = authority.turnId; // 撤销记忆、接手事件与日志一律用它，不用宿主给的轮号
  const callActive = this.isRunning() && !!this._abortController && !this._abortController.signal.aborted;
  const revocation = authority.revoke(
    typeof cause === 'string' && cause.trim() ? cause.trim() : null, callActive);
  if (!revocation) {
    // 已撤销：不重复通知，但仍确保在途执行段停下。
    if (callActive) this._abortController!.abort(new Error('Interrupted by user'));
    return null;
  }
  this._revokedTurns.set(authorityId, revocation);
  if (revocation.cause) this._interruptCause = revocation.cause;
  this.logger.info('Execution turn revoked', { turnId: authorityId, cause: revocation.cause ?? undefined, callActive });
  const context: TurnInterruptedContext = {
    turnId: authorityId, runtimeInstanceId: this.readExecutionStatus().runtimeInstanceId,
    cause: revocation.cause, revokedAt: revocation.revokedAt, callActive, agent: this,
  };
  for (const listener of this._turnRevokedListeners) {
    try { listener(revocation); }
    catch (error) { this.logger.error('Turn revocation listener failed', { turnId: authorityId, error: String(error) }); }
  }
  this.hooksRegistry.fire(CoreLifecycle.TurnInterrupted, context);
  if (callActive) this._abortController!.abort(new Error('Interrupted by user'));
  return revocation;
}

/** 收口：在预算内等待收口钩子；超预算记日志后结束，不阻塞调用方。 */
private async _settleTurn(authority: TurnAuthority, outcome: CallOutcome): Promise<void> {
  const context: TurnSettledContext = {
    turnId: authority.turnId, runtimeInstanceId: this.readExecutionStatus().runtimeInstanceId,
    outcome, revoked: authority.revoked, cause: authority.revocation?.cause ?? null, agent: this,
  };
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      this.hooksRegistry.executeVoid(CoreLifecycle.TurnSettled, context),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(
          `TurnSettled hooks exceeded budget (${this._turnSettledHookBudgetMs}ms)`)), this._turnSettledHookBudgetMs);
        timer.unref?.();
      }),
    ]);
  } catch (error) {
    this.logger.error('TurnSettled hooks did not finish within budget', {
      turnId: authority.turnId, error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
}
```

**调用开始处建权**（约 L549，创建 `_abortController` 之前）：

```ts
// 无宿主托管时一次框架调用就是一轮：尚无继续权则在本调用上自发一张。
if (!this._turnAuthority) {
  this._turnAuthority = new TurnAuthority(randomUUID());
  this._turnExplicit = false;
}
```

创建 `_abortController` 之后紧接着：

```ts
// 调用在已撤销的继续权下启动（例如出队后、调用开始前被打断）：立即中止，
// 步循环在首个检查点结束，不发出模型请求。
if (this._turnAuthority.revoked) this._abortController.abort(new Error('Interrupted by user'));
```

**调用结束时收口**（约 L886 的 `finally` 块开头，在现有清理语句之前）：

```ts
// 自发的轮随调用结束收口。失败路径的 segmentOutcome 已在 catch 内赋值。
if (!this._turnExplicit) {
  const authority = this._turnAuthority;
  this._turnAuthority = null;
  if (authority) {
    void this._settleTurn(authority, segmentOutcome ?? {
      status: 'failed', reason: 'error', response: '', steps: this._currentStep + 1,
      startedAt: callStartTime, finishedAt: Date.now(),
      error: { category: 'exception', message: 'call ended without an outcome' },
    });
  }
}
```

**口径一致**（约 L723，suspended 盖戳之前）：

```ts
// 口径一致（ADR-0066）：本轮继续权已撤销时，段不得回报完成。
if (this._turnAuthority?.revoked && result.finishReason === 'completed') {
  result.finishReason = 'cancelled';
  result.completed = false;
}
```

**`interrupt()` 改为薄封装**（约 L1172，保留签名与返回值含义）：

```ts
interrupt(cause?: string): boolean {
  const authority = this._turnAuthority;
  if (!authority) return false;
  const callActive = this.isRunning() && !!this._abortController && !this._abortController.signal.aborted;
  this.revokeExecutionTurn(authority.turnId, cause ?? null);
  return callActive;
}
```

### A3. 生命周期、声明校验、类型、注册表

**`lifecycle.ts`**：`CoreLifecycle` 在 Call 级之后新增一组：

```ts
  // ========== 整轮级（ADR-0066）==========
  /** 整轮接手：本轮继续权被撤销、执行端接手那一刻；每轮至多一次 */
  TurnInterrupted = 'TurnInterrupted',

  /** 整轮收口：整轮完全退卷后；每轮至多一次 */
  TurnSettled = 'TurnSettled',
```

`CallFinishContext` 之后新增两个上下文：

```ts
/** 整轮接手上下文（ADR-0066）：只保证同步部分先于中止信号完成；返回的 promise 不被等待。 */
export interface TurnInterruptedContext {
  turnId: string;
  runtimeInstanceId: string;
  /** 首次撤销申报的原因；未申报为 null。框架不解释。 */
  cause: string | null;
  revokedAt: number;
  /** 撤销时是否有执行段正在运行。 */
  callActive: boolean;
  agent: Agent;
}

/** 整轮收口上下文（ADR-0066）：在预算内被等待；每轮至多一次。 */
export interface TurnSettledContext {
  turnId: string;
  runtimeInstanceId: string;
  outcome: CallOutcome;
  /** 本轮继续权是否被撤销过。 */
  revoked: boolean;
  /** 撤销原因；未撤销或未申报为 null。 */
  cause: string | null;
  agent: Agent;
}
```

**`hook-declarations.ts`**：两个新生命周期只允许 `observe`。它们不在 `GUARD_LIFECYCLES` / `TRANSFORM_LIFECYCLES` 中，现有校验自然报 `invalid_kind_lifecycle`；把报错文案里的合法值列表保持不变即可。新增类型别名 `TurnInterruptedHook`、`TurnSettledHook`（`void | Promise<void>`）。

**`types.ts`**：

- `DecisionContext` 联合类型加入 `TurnInterruptedContext`、`TurnSettledContext`。
- `AgentConfig` 加入 `turnSettledHookBudgetMs?: number`。
- `QueuedInput` 与 `UserTurnInput` 加入 `ownerTurnIds?: string[]`，注释：仅提醒使用；列出产生这条提醒的工作所归属的轮次，任一轮的继续权已被撤销时宿主在准入前拒绝它（ADR-0066）。

**`hooks-registry.ts`** 新增不等待分发：

```ts
/**
 * 通知类钩子的不等待分发（ADR-0066 接手）。按顺序同步调用每个启用的钩子：
 * 每个钩子的同步部分立即执行，返回的 promise 不被等待。调用方拿回控制权时，
 * 全部钩子的同步部分已经跑完。同步抛错与异步拒绝都只记日志，不影响后续钩子。
 */
fire(lifecycle: CoreLifecycle, context: DecisionContext): void
```

实现沿用 `execute` 的顺序法则、日志作用域（`runWithLogScope` 的字段与标签一致）、`hook.invoked` 事件与 `notifyInvocation`（在钩子落定时上报耗时）。钩子方法不存在时的处理与 `execute` 一致。

**`index.ts`**：导出 `TurnAuthority`、`TurnAuthorityView`、`TurnRevocation`、`TURN_SETTLED_HOOK_BUDGET_DEFAULT_MS`，以及两个新上下文类型和两个钩子类型别名（与现有生命周期导出放在一起）。

### A4. `background-access.ts`：归属与唤醒门禁

```ts
export interface BackgroundWorkSpec {
  id: string;
  summary: string;
  sessionId?: string | null;
  /** 归属轮次（ADR-0066 决策 4）。缺省按接入实例的默认归属在登记时捕获；显式 null 表示归属会话，不随单轮撤销处理。 */
  ownerTurnId?: string | null;
}

export interface BackgroundWorkHandle {
  readonly id: string;
  readonly sessionId: string | null;
  readonly workScope?: string;
  /** 登记时捕获的归属轮次；null 表示归属会话。 */
  readonly ownerTurnId: string | null;
  release(): void;
}

export interface BackgroundAccessOptions {
  /* 既有字段不变 */
  /** 工作归属缺省（ADR-0066）：'turn' 归属登记时的当前轮（框架默认）；'session' 归属会话。 */
  defaultOwner?: 'turn' | 'session';
}

export interface PendingWorkHost {
  registerPendingWorkProvider(source: string, provider: () => PendingWakeup[]): () => void;
  /** 当前持有继续权的轮次；无活动轮返回 null。接入实例在登记工作时读取。 */
  getExecutionTurnId?(): string | null;
  /** 订阅轮次继续权撤销；返回 identity-safe 注销器。 */
  onExecutionTurnRevoked?(listener: (revocation: TurnRevocation) => void): () => void;
}

export interface WakeupDeliveryEvent {
  /* 既有字段不变 */
  /** 与 workIds 对齐的归属轮次；null 表示归属会话。宿主据此在准入前拒绝提醒。 */
  ownerTurnIds: Array<string | null>;
}
```

行为：

- `registerWork`：`ownerTurnId = spec.ownerTurnId === undefined ? (defaultOwner === 'turn' ? host?.getExecutionTurnId?.() ?? null : null) : spec.ownerTurnId`。`WorkRecord` 记 `ownerTurnId` 与 `revokedOwner: boolean`（初始 false）。
- `attachAgent`：保存宿主引用；宿主提供 `onExecutionTurnRevoked` 时订阅，注销器在 `_detachProvider` 与 `dispose` 中调用。
- 新增 `releaseWorksOwnedByTurn(turnId)`：对每个 `ownerTurnId === turnId && !released` 的工作，置 `revokedOwner = true`，移除它处于 `queued` 的通知，然后 `_releaseWork`。已 `inflight` 的通知撤不回，由宿主准入门禁处理；`unsent` 的滞留通知保留，`bg_status` 仍可补取。
- `submitNotice`：工作存在但 `revokedOwner` 为 true 时直接返回，不入队。
- `pendingWakeups`：不变（已释放的工作本就不申报），因此归属已撤销轮的工作不再把回合改判为挂起。
- `_flush`：构造事件时在收集 `workIds` 的同一循环里收集 `ownerTurnIds`，两者按序对齐。

### A5. Viewer（`packages/viewer/src/viewer-worker.ts`、`viewer-html/js-inspector.ts`）

- `enqueueQueuedInput` 末尾增加可选参数 `ownerTurnIds?: string[]`；仅当 `kind === 'reminder'` 且数组非空时写入 `queuedInput.ownerTurnIds`（过滤非字符串）。
- `submitUserTurn` 的调用处（约 L1413）追加实参 `input.kind === 'reminder' ? input.ownerTurnIds : undefined`。
- 宿主邮箱路径不需要改：`describeDirectInput` 与 `project` 都是整体展开，字段原样穿过。
- `js-inspector.ts` 的生命周期顺序表（约 L20）加入 `TurnInterrupted`、`TurnSettled`，放在 `CallFinish` 之后。

### A6. `packages/shell-feature`

**`ShellFeatureConfig` 新增**：

```ts
/**
 * 后台任务归属本轮并随撤销处置（ADR-0066）。开启后：后台任务归属启动它的那一轮；
 * 该轮继续权被撤销时任务不再唤醒 agent（已排队通知丢弃、在途提醒在准入前被拒绝），
 * 轮次收口时终止这些进程。默认关闭：任务归属会话、跨轮存活并照常提醒，行为与现状一致。
 */
bindBackgroundTasksToTurn?: boolean;
```

- `ensureAccess`：向 `BackgroundAccess` 传 `defaultOwner: this.bindBackgroundTasksToTurn ? 'turn' : 'session'`。
- `static hooks` 新增 `settleOwnedBackgroundTasks: { lifecycle: CoreLifecycle.TurnSettled, kind: 'observe' }`。
- 新增方法：

```ts
/** 整轮收口（ADR-0066）：本轮继续权被撤销时，终止归属本轮的后台任务。 */
async settleOwnedBackgroundTasks(ctx: TurnSettledContext): Promise<void> {
  if (!this.bindBackgroundTasksToTurn || !ctx.revoked || !this._registry) return;
  const owned = this._registry.runningTasksOwnedByTurn(ctx.turnId);
  if (!owned.length) return;
  for (const task of owned) this._registry.kill(task.id, { graceful: true });
  // kill 只发送终止信号并置逻辑终态，进程是否已退出在此不确认。
  logger.warn('本轮继续权已撤销，已向归属本轮的后台任务发送终止信号（进程退出未在此确认）', {
    turnId: ctx.turnId, cause: ctx.cause, taskIds: owned.map(task => task.id),
  });
}
```

- `BgRegistry` 新增 `runningTasksOwnedByTurn(turnId: string): BgTask[]`：`status === 'running'` 且 `task.work.ownerTurnId === turnId`。
- `createViewerUserTurnDeliver`：请求体加入 `ownerTurnIds: event.ownerTurnIds`。
- `README.md` 记录新配置。

### A7. 测试与构建

新增 `packages/core/test/turn-authority.test.ts`（用现有的桩 LLM 与 Feature 写法）：

1. 托管轮：`beginExecutionTurn` → `revokeExecutionTurn(id, 'user')` → 接手钩子恰好一次，再次撤销返回 null 且不再触发；钩子在被调用时读到的中止信号尚未升起。
2. 接手钩子异步拒绝：只记日志，不抛出，不影响后续钩子。
3. `finishExecutionTurn`：收口恰好一次，带正确结局、`revoked`、`cause`；收口钩子挂起超过预算（配置很小的预算）时不阻塞。
4. 段前撤销：未 `beginExecutionTurn` 直接撤销 → 接手一次；随后 `finishExecutionTurn` → 收口一次。
5. StepFinish 窗口：StepFinish 守卫内调用 `revokeExecutionTurn` 并返回 Continue，模型无工具调用 → 段结局为 `cancelled`、`interruptedBy` 为申报原因。
6. `isExecutionTurnRevoked` 在收口后仍为 true；撤销另一轮的 id（托管轮）返回 null 且不触发任何钩子。
7. 无托管：`interrupt()` 触发接手，调用结束后收口一次；没有继续权时返回 false。
8. 自发轮运行中按宿主的另一轮号撤销：接手一次、控制器被中止，返回的记录取继续权自身的轮号。
9. 段前撤销后另一轮先获准并结束：原轮仍收口一次，带 `revoked` 与原因。
10. 在已撤销的继续权下启动调用：不发模型请求，段结局 `cancelled`。

扩展 `background-access.test.ts`：缺省归属本轮与显式归属会话；撤销后归属本轮的工作不再申报、已排队通知被丢弃、之后的 `submitNotice` 被丢弃；归属会话的工作不受影响；事件携带与 `workIds` 对齐的 `ownerTurnIds`。扩展 `hook-declarations.test.ts`：在两个新生命周期上声明 guard 报 `invalid_kind_lifecycle`。

Shell 新增 `turn-revocation.test.ts`：开启配置时任务归属本轮、撤销后不再投递、收口时任务进入 `killed`；关闭配置时同一流程下任务继续运行并照常提醒；投递请求体含 `ownerTurnIds`。

Viewer 扩展 `viewer-worker-user-turn.test.ts`：带 `ownerTurnIds` 的提醒经 submit 与 claim 往返后字段保留。

完成后在 AgentDev 仓库根执行 `npm run build` 与全量测试。

---

## 工作项 B：AgentDevClaw

前提：工作项 A 已构建（Claw 经 junction 使用框架 dist）。

### B1. `server/call-arbiter.js`

- `enqueue` 的 entry 加入 `ownerTurnIds`（仅非空字符串数组时携带）；`_drainViewerQueuedInputs` 转发 `data.input.ownerTurnIds`。
- `interruptActive`：记录打断事件后调用 `this._agent.revokeExecutionTurn?.(envelope.id, cause ?? null)`。它现状只记录事件、不调用 `agent.interrupt`，在途调用的中止来自 `stopTurn` 里显式的 `agent.interrupt` 与整轮停止信号。改由撤销原语承担后，托管轮按信封 id 命中，无托管轮按 A2 的规则命中当前调用。每条打断路径都经它撤销继续权，接手由此唯一触发（幂等）。返回形状不变。
- `stopTurn` 的 `accepted` 分支改为：先 `revokeExecutionTurn(envelope.id, 'user')` 并保留返回的撤销记录，再 `interruptActive(..., { clearQueue: false, cause: 'user' })`，再 `signal.abort(...)`；撤销记录的 `callActive` 为 true 时调用 `DebugHub.cancelInputRequests`。删除对 `agent.interrupt('user')` 的直接调用。
- 新增 `_rejectOrphanedReminder(envelope)`：`kind === 'reminder'` 且 `ownerTurnIds` 中任一字符串命中 `agent.isExecutionTurnRevoked` 时，推入一条打断事件（`reason: 'reminder owner turn revoked'`，`cause: 'owner_revoked'`）并返回 true。
  - 有宿主轮次控制时在 `beforeInputConfirmation` 的许可判定之后调用：命中则抛错，由既有 catch 排空为取消；许可已请求，结局经 `flushTurnOutcome` 如实回报。
  - 无宿主轮次控制时在 `_runEnvelope` 进入循环之前调用，由循环首行的排空取消。
- `_kick` 的 `finally`：无论执行是否开始，都算出整轮结局并 `await this._agent.finishExecutionTurn?.(envelope.id, outcome)`。执行已开始或已请求许可的结局沿用现有算法；两者都没有时用 `{ status, reason, steps: 0, startedAt: envelope.createdAt, finishedAt, response: '', interruptedBy? }`（取消对应 `interrupted`，失败对应 `error`）。宿主回报（`permitRequested` 分支）的现有逻辑不变。

### B2. 提醒字段转发

- `scripts/runtime-passive-mailbox.js` 的 `enqueue`：提醒携带 `input.ownerTurnIds`（非空字符串数组时）。
- `run-prebuilt-agent.js` 中 coder-dispatch 的通知投递（约 L1294）不是 Shell 提醒，不携带该字段，不改。

### B3. `scripts/coder-job-execution.js`

- `deliverWakeup` 接收 `ownerTurnIds` 并在非空时带入 envelope。
- `cancel`：给 `arbiter.interruptActive` 传 `cause: 'coder-job-cancel'`；其后既有的 `agent.interrupt('coder-job-cancel')` 保留（继续权已撤销时是空操作）。须保持的可观察契约：被取消的轮 `CallOutcome.interruptedBy === 'coder-job-cancel'`。

### B4. `prebuilt-agents/official/coder/agent.js`

Shell 装配加入 `bindBackgroundTasksToTurn: true`。编程小助手不变。

### B5. 前端生命周期文案

- `public/src/modules/overview-data.js`：生命周期顺序表在 `CallFinish` 之后加入 `TurnInterrupted`、`TurnSettled`。
- `public/src/modules/debug-features-hooks.js` 与 `debug-overview.js` 的说明表各加两条：

| 生命周期 | 中文 | English |
| --- | --- | --- |
| TurnInterrupted | 整轮接手：本轮继续权被撤销时触发一次。只保证同步部分先于中止信号完成，返回的 promise 不被等待；用于停止产生新效果（唤醒、新任务）。 | Turn interrupted: fires once when this turn's permission to continue is revoked. Only the synchronous part is guaranteed to finish before the abort signal; the returned promise is not awaited. Use it to stop producing new effects (wakeups, new tasks). |
| TurnSettled | 整轮收口：整轮完全退卷后触发一次（在途工具已返回、各执行段 CallFinish 已跑、结局已算定）。在预算内被等待；用于终止归属本轮的进程、释放资源。 | Turn settled: fires once after the whole turn has unwound (in-flight tools returned, every segment's CallFinish run, outcome decided). Awaited within a budget. Use it to terminate processes owned by the turn and release resources. |

### B6. 测试

- `test/call-arbiter.test.js`：`stopTurn` 使桩 agent 的 `revokeExecutionTurn` 恰好调用一次且 `finishExecutionTurn` 在 `callFinished` 监听器之前完成；段前停止同样触发收口；带已撤销归属的提醒在准入处被取消、不进入执行、结局回报为取消；无轮次控制时同样在循环首行取消。
- `test/coder-job-execution-interrupt.test.js`：按 B3 的可观察契约调整断言。
- `test/coder-job-shell-ownership.test.js`：开启 `bindBackgroundTasksToTurn` 后，用户停止工单的执行轮 → 归属该轮的任务进入 `killed`、其提醒不再开启新一轮、工单以中断收场；归属会话的任务不受影响。
- 宿主邮箱往返：带 `ownerTurnIds` 的提醒经 `submit` 与 `claim` 后字段保留（加在现有 `manual-stop-*` 测试中）。
- 全量 `npm test`、`npm run check:frontend-globals`。

### B7. 宿主账本结清被拒的提醒

托管路径下，带 `ownerTurnIds` 的提醒经宿主账本准入：运行时邮箱用探测轮号 X 认领（账本把输入租给 X），并以 X 为信封 id 入队。仲裁器先 `permitSegment(X)`（账本插入轮次行并设为活动轮）；归属轮的继续权已撤销时，`_rejectOrphanedReminder` 拒绝它，收尾为 `finishTurn(X, { status: 'cancelled', interruptedBy: 'owner_revoked' })`。`finishTurn` 现状只写结局、清活动轮，输入行仍是 `pending`、租约指向 X。下次空闲认领时，`claimInput` 的守卫（租约仍有效且所属轮不存在才返回 `leased`）因轮次行已存在而不成立，同一条提醒被重新认领、再次被拒，每个轮询周期循环一次，每圈多写一行轮次记录。

Coder 工单内的 Shell 提醒直接进仲裁器、不经账本；这个循环只出现在开启归属配置、且提醒经账本投递的运行时。

- `server/manual-stop-ledger.js` 的 `finishTurn`：写结局、清活动轮之后，若结局为 `cancelled` 且 `interruptedBy === 'owner_revoked'`，在同一事务内把本轮租着、仍为 `pending` 的输入置为 `cancelled`、`cancelled_by = 'owner_revoked'`（按 `lease_turn` 与 `lease_epoch` 定位；不清租约列，与停止截点的写法一致）。`already-finished` / `unknown-turn` 仍先返回，保证幂等。
- `scripts/coder-job-execution.js` 的 `onCallFinished`：`ownedTurns.delete(envelope.id)` 提前到 `!grant` 判断之前，避免被拒提醒在工单结束后留下永久记录。
- 测试：账本单元用例（正例；三类反例：用户取消且已消费的输入仍为 `consumed`、租给另一活动轮的输入不受影响、未出租的输入不受影响）；在 `test/manual-stop-three-queues.test.js` 的真实夹具上复现循环，断言修复后不再认领、后续用户消息能到达模型。该集成用例在加入账本规则之前必须失败。

提交：各自仓库本地提交，不推送；只暂存本工作项改动的文件，不暂存 `docs/` 下的改动。

---

## 验收

1. 逐文件核对两个仓库的 diff 与本计划一致，`git diff --check` 无告警。
2. 两个仓库的全量测试与构建真实通过（看退出码与失败数）。
3. 对照 ADR-0066 验收场景：在途提醒（B6 的工单场景测试）、配置关闭（Shell 测试）、时间窗（core 的段前与 StepFinish 窗口、仲裁器的段前停止）、不触发（重复与迟到的停止、主动待命）。
4. 未做真实界面的端到端冒烟时如实注明。

## 已知限制

- 撤销记忆只在运行时进程内：进程重启后，旧进程留下的在途提醒按现状处理。
- `interruptActive` 保留原名与可选的轮寻址；不带轮身份的调用仍指向当时活跃的轮，属既有行为。
- 收口时 `kill` 只发送终止信号并置逻辑终态，不确认进程已退出（与 ADR-0065 的口径一致）。
- B7 只结清宿主账本里的输入。Viewer 自有的持久认领（`command-input/claim`，认领后保留直到确认）用于「有线程身份但没有停止绑定」的运行时，被拒的提醒在那里同样不会被确认；Claw 的预制运行时都注册停止绑定、走宿主账本，这条路径当前不可达，未处理。
