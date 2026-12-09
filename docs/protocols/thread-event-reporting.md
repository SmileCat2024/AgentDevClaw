# Runtime 线程事件上报与回执协商

`POST /protoclaw/thread_events` 是 runtime 向 Claw server 上报执行事实的入口：
turn.* / item.* 事件逐条上报，server 侧 `board.recordRuntimeEvent` 落看板，
轮次终态再经 SSE 帧与订阅钩子扇出（ADR-0042 决策 4）。持久化与终态扇出的权威
在 server，runtime 的上报始终是 best-effort：失败只留痕，不改变 call 结果。

## 请求

```text
POST /protoclaw/thread_events
Authorization: Bearer <内部 token>        （既有内部认证，不因本协商改变）
Content-Type: application/json
Prefer: return=minimal                     （可选，见下）
```

```json
{ "agentId": "...", "sessionId": "...", "runtimeInstanceId": "...", "event": { "type": "turn.completed", ... } }
```

`event` 形状由 `scripts/turn-event-mapping.js` 产出，与无头单会话 CLI 消费的
`turn.*` 事件同构。

## 回执协商

`recordRuntimeEvent` 的实现结果里带整份看板状态（`state`，含全部执行事件正文）。
runtime 的 `postJson` 会解析回包，但这条上报不使用其中任何字段，因此支持轻量回执：

| 请求 | 响应正文 |
|---|---|
| 无 `Prefer`、或偏好不是唯一接受形态 | `{ ok, applied, reason?, state? }`——完整旧响应 |
| 整头恰为裸 `return=minimal` | `{ ok: true, applied: true }`；未应用时为 `{ ok: true, applied: false, reason }` |

- 轻量响应的 HTTP 状态仍为 200，仍带 `ok` / `applied`（含未应用 `reason`），
  **不带 `state`**；并回 `Preference-Applied: return=minimal`。
- **不是通用 Prefer 解析**。唯一接受的形态是整头恰好等于裸 `return=minimal`
  （大小写不敏感，允许首尾空白）。以下一律按未请求处理、返回完整旧响应：
  多偏好（如 `return=minimal, respond-async`）、带参数（如
  `return=minimal; foo=bar`）、任何引号（含 `foo="x, return=minimal"` 这类在
  别的偏好值里出现同样文字、以及缺一侧引号）、等号两侧带空白
  （`return = minimal`）。这样「未识别请求保持完整旧响应」才是可承诺的
  兼容语义，不会被同一请求头里的其他内容误触发。
- 裁剪只发生在响应正文：落板内容、事件顺序与游标、服务端错误响应形态
  （`{ ok: false, code, message }` 与非 200 状态码）、终态扇出的发布事实
  都不变。终态发布用的是 `recordRuntimeEvent` 的原始结果（依赖
  `state.workThreadId` 归并线程），不得用裁剪后的对象顶替。

## 失败语义

两侧的失败边界不同，不要混为一谈：

- **runtime 侧静默**：`reportThreadEvent` 内的任何异常——网络失败、服务端
  非 2xx 错误响应（`postJson` 对非 2xx 抛错）、回包解析失败——都只放弃本次
  上报，不重试、不改变 call 结果。上报是观测链。
- **服务端侧正常错误响应**：落板过程本身出错时，无论请求是否协商轻量回执，
  都按既有错误约定返回 `{ ok: false, code, message }` 与非 200 状态码
  （如 500），且不附 `Preference-Applied`。

## 版本兼容

协商是加法式的，两个方向都可混跑：

- 新版 runtime + 旧版 server：旧 server 忽略 `Prefer`，照旧回完整响应；
  runtime 解析但不使用回包字段，只有带宽代价，无行为差异。
- 旧版 runtime + 新版 server：旧 runtime 不带 `Prefer`，拿到完整响应，
  行为与改造前完全一致。
- 其它既有调用方（若存在）不带 `Prefer`，默认走完整响应，无需改动。
  本文只依据运行时这一新调用方的实际请求形态做协商，不对具体还有哪些
  调用方作断言。

## 验证

- `test/thread-turn-fact-publish.test.js`：真实落盘 + 真实看板下锁定回执形状、
  未识别偏好与异常路径、持久化顺序与游标、终态扇出次数，以及在 594 KiB 量级
  看板上回放一轮 11 次上报的传输 JSON 字节对照。该用例只断言传输字节与落板
  结果，不测量磁盘 I/O 或耗时：完整回执随看板体积线性增长，轻量回执只有
  `ok` / `applied` 两项。
- `test/runtime-thread-event-receipt.test.js`：fork 真实 `run-prebuilt-agent.js`，
  经平台面替身捕获每次上报的请求头，确认运行时确实协商了轻量回执，且事件
  payload 与上报顺序保持原契约。
