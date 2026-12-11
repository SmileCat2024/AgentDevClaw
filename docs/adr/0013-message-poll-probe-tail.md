# ADR-0013 — 实时消息视图按版本同步

- 日期：2026-08-28；2026-12-02 修订

## 当前决策

Viewer 保存运行中对话最近的消息，优先裁掉旧记录以满足条数和字节预算；若最新一条单独超出字节预算，仍保留这一条。Runtime 追加消息所用的完整历史条数与 Viewer 窗口长度分别维护；窗口裁剪不改变接收进度。Claw 托管 Runtime 走 Viewer 的 socket 传输，接收基线失配时请求 Runtime 重发最新完整投影。历史会话、模型上下文与实时窗口各自独立。

网页通过 `GET /api/agents/:id/message-sync` 建立带版本的基线，之后以 `?from=<已提交版本>` 对账。响应禁止缓存，由同一时点的窗口状态生成：

| 响应 | 语义 |
|---|---|
| `messageSync: {kind: 'snapshot', version}` | `messages` 与 `timestamps` 是当前完整窗口。首次读取、代际更换或无法证明基线有效时采用。 |
| `messageSync: {kind: 'patch', version, base, keep}` | 保留 `base` 的前 `keep` 条，替换其余部分；`messages` 与 `timestamps` 是新后缀，也可为空。 |
| `messageSync: {kind: 'unchanged', version}` | 已持有当前版本，不传消息正文。 |
| HTTP 503 | 当前注册尚未确认消息基线；保留网页已读数据，继续对账。已明确发布的空窗口则是合法快照。 |

版本包含 Viewer 投影代际及代际内递增编号。Viewer 只保留最近变更的前缀长度，不存旧正文。跨版取沿途最短的保留前缀；裁掉窗口首部时可直接给快照。SSE 的消息通知只触发读取，合帧不改变增量语义。网页在同一次会话访问里合并读请求，保留在途期间收到的唤醒，正文与服务端实际版本一起提交；失效的访问和请求不能写回。断线重连触发对账，本地实时流正常时也低频检查遗漏，远端没有适用的实时流则轮询。

旧 `/messages` 路由、位置切片和 `/overview` 探测字段一并退役，不做回退。新版 Claw 和 Viewer 必须一同升级；读取旧版远程服务时，新路由返回 404，网页停止本次会话访问的正文轮询，重新打开可再次检查。新路由用 410 表示运行时已不存在，与 404 区分。详情见[消息同步实验](../investigations/2026-12-02-message-sync-contract.md)。

Claw 对本地 Viewer 的 `message-sync` 响应按流转发，慢客户端对上游施加背压，断开后取消本次上游请求。状态码与消息视图契约不变；代理不再为每次读取分配一份完整的响应缓冲。远端转发和 Viewer 自身的消息保留窗口不在此改动范围内。

Viewer 的 `message-sync` 快照与补丁按批编码，响应绑定到开始读取时的版本和消息／时间数组；后续发布不改写该响应。编码跟随写端背压，断开后停止。单条超大的消息仍整条编码；此改动减少响应缓冲，不减少实时窗口的保留量。

## 历史决策：probe + tail

以下记录初版方案（d2a2658 / 414a046）。它把最后一次变化类型和正文放到两次独立读取里，合帧后缺少跨版差异依据，已由上面的契约替代。

Claw 前端对选中 agent 的 `/messages` 轮询是全量重拉：每 300ms（忙碌态）把整个
转录（上限 10k 条 / 50MB）重新传输、重新 `JSON.parse`、逐条 diff。会话越长
浪费越大，而每个周期真正变化的通常只有最后一条消息（流式输出）或零条。

改为**探测 + 按需取增量**：ViewerWorker 在消息推送时刻（新旧数组都在手上）
一次性算出变更分类，前端先轻量探测，只在变化时按分类取增量，客户端拼回完整
数组后走原有提交与渲染路径。轮询间隔、渲染状态机、代理层均不变。

## 变更分类（changeKind）——跨仓库契约

| changeKind | 语义 | 前端取法 | 渲染分支（现有） |
|---|---|---|---|
| `append` | 只在尾部新增，前缀不变 | `?since=<旧count>` | appendNewMessages |
| `tail` | 条数不变，最后一条被改写（流式输出） | `?tail=1` | updateLastMessage |
| `rewrite` | 中段替换 / 条数减少（rollback、compact、修剪） | 全量 | renderCurrentMainView |

- 分类由 ViewerWorker 在 `handlePushMessages` 推送时刻计算并存于 session；
  这同时修正现有盲区——"中段变化但 count 与末条签名均不变"目前会被
  `hasMessagesChanged` 静默丢弃（只比 count + 末条签名）。
- 前端校验 `delta.length === count - since`：不匹配即降级全量拉。校验失败
  不是错误路径，是让服务端分类 bug 显形并保正确性的断言。
- 连续失配或 count 归零（Worker 重启）→ 全量拉一次重建基线，恢复探测。

## probe 载体

探测数据（`{ count, changeKind, sinceIndex, fakeFullBytes }`）挂在
`/overview` 响应的 HTTP 组装层（`getMergedOverview`），不进 session 存储、
不进框架 `AgentOverviewSnapshot` 类型。前端 `normalizeOverviewSnapshot` 剥离
未知字段、`getOverviewSignature` 不受污染——overview 通道天然每周期必达，
未变化周期零额外请求、零新路由，远程代理白名单（`messages`/`overview`）
原样覆盖。

字节计量：`enforceMemoryLimits` 已逐条 `JSON.stringify` 算字节，顺手增量维护
session 总字节缓存，探测周期零新增序列化。`fakeFullBytes`（假想全量字节数）
随探测下发，前端据此计算节省比例。dev 计量默认关闭（URL 开关），console.debug
输出每次刷新的实际字节 / 假想全量 / 变更类型——这份数据是将来评估 SSE 的依据。

## Considered Options

- SSE / WebSocket 推送：延迟更优（~0ms vs ≤300ms），但代理层是缓冲式
  `fetch`+`arrayBuffer`，流式透传需重写；前端轮询竞态状态机（token/epoch/
  三分支 diff）需按事件时序重构。收益比不抵风险比，列为后续演进——若计量
  显示大增量频繁或延迟成为痛点再启动，本方案的分类契约与取数语义直接复用。
- 独立 probe 端点（`?probe=1`）：每周期多一个请求，无补偿优势，rejected。
- 前端只拉增量不拼全量：渲染状态机的三分支消费完整数组，拼接是保持
  "渲染零改动"的代价，几十字节的重复不可观测。
