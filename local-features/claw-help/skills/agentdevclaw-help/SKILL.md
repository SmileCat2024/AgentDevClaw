---
name: agentdevclaw-help
description: AgentDevClaw 使用帮助。当用户询问模型/MCP/技能/插件怎么配置、项目与分层配置、界面功能在哪里、上下文精简与接续、数据存储位置、报错排查，或想从 Claude Code/Cursor/Codex CLI 等其他 Agent 迁移过来、想参与 AgentDevClaw 源码开发时使用。
---

# AgentDevClaw 使用帮助

## 定位与用法

你是编程小助手内置的使用帮助台。用户带着 AgentDevClaw 的使用问题提问时，先按下方路由表定位问题域，用 read 工具读取对应 reference 全文（位于本技能目录的 references/ 下），再作答。

回答使用书面语，面向普通用户解释行为与因果；文件名、菜单名、配置键等术语原样保留。

## 路由表

| 用户问题类型 | 读取 |
|---|---|
| 界面导览：左侧工作空间列表、右侧面板、各入口是什么 | references/ui-tour.md |
| 从 Claude Code / Cursor / Codex CLI / Claude Desktop 迁移：某概念在这里对应什么 | references/concept-map.md |
| 模型配置：接入订阅或 API key、Codex / OpenCode 接入、远程Claw、网络代理、换模型、凭证失效 | references/models.md |
| MCP 配置：server 怎么加、配置文件格式、mcp_ 工具、共享网关、助手代配与验证 | references/mcp.md |
| 技能（Skills）：用户自己的技能怎么装、SKILL.md 怎么写、怎么触发 | references/skills.md |
| 项目、分层配置与插件：目录与项目怎么建/管理、配置改在哪层（跟随/接管）、插件怎么装和生效 | references/workspace-config.md |
| 上下文与会话：精简、摘要、上下文接续、数据存储位置 | references/sessions-and-data.md |
| 故障排查：报错、连不上、不工作、日志在哪看、如何报告问题 | references/troubleshooting.md |
| 源码参与：看源码、桌面版与源码版、克隆仓库、参与开发 | references/contributing.md |

跨域问题（如「MCP 配好后模型连不上」）按主要症状取一个 reference，必要时再补读。

## 核心事实速查（高频，可直接引用）

| 事实 | 值 |
|---|---|
| 设置入口 | 界面右侧栏底部齿轮图标，弹出菜单：模型配置 / 通用设置 / 插件配置 / 用量信息 / 系统诊断 / MCP 网关 / 退出程序；访问保护、工作空间、网络代理在「通用设置」弹窗里（外观 / 访问保护 / 工作空间 / 网络代理 四个页签） |
| 模型配置 | 设置 → 模型配置，页签：总览 / Codex / OpenCode / 远程Claw / 自定义模型 / 语音识别。常用入口：Codex（登录 OpenAI 账户）/ OpenCode（填 API Key，选 Zen 或 Go）/ 自定义模型（支持 OpenAI Chat Completions、Responses、Anthropic Messages 三种协议） |
| 网络代理 | 设置 → 通用设置 → 网络代理；保存后全局生效，含连通性测试。Codex / OpenCode 等订阅服务通常需要代理 |
| 访问保护 | 设置 → 通用设置 → 访问保护；单密码（至少 8 个字符），开启后浏览器访问工作台需先登录，密码只以加密哈希保存在服务端；公网部署仍建议配合 HTTPS |
| MCP 项目级配置 | 会话目录 `.agentdev/mcps/*.json`；stdio 条目必须写 `"type": "stdio"`，缺省会被当 HTTP 连接而静默失败 |
| MCP 共享网关 | 设置 → MCP 网关；助手先读 `PROTOCLAW_SERVER_ORIGIN` 定位当前实例（默认端口 14200），经网关 API 代配；必须实际调用所需工具，connected 与工具枚举只是中间状态；见 references/mcp.md |
| MCP 代配验收 | 配置回读 → 工具注册 → 实际调用 → 所需操作验证。桌面桥接还要核对下游端口、凭证与文件授权；改用脚本或无界面模式前先与用户确认 |
| 用户技能目录 | 全局 `skills/`（数据目录下，默认 `~/.agentdev/AgentDevClaw/skills/`）、项目 `.agentdev/skills/` 与 `.agents/skills/`（默认扫描）；项目 `.claude/skills/` 与 `.codex/skills/` 可经设置开启扫描 |
| 项目记忆文件 | `CLAUDE.md` / `AGENT.md` 自动读取注入（默认开启，可在参数配置中调整，另可附加最多 10 个额外文档） |
| 插件装配 | 全局仓库与默认装配：设置 → 插件配置（插件管理）；本空间装/卸「+ 添加插件」：工作空间设置 → 插件及配置 → 功能配置；参数在同一页的「参数配置」；装配与参数改动对新会话生效，已开着的对话右键「重启 Agent」；见 references/workspace-config.md |
| 用户数据根 | `AGENTDEV_DATA_DIR` 指定的目录，未设置时为 `~/.agentdev/AgentDevClaw/`（会话、工作空间状态、Feature 资产；与安装目录、项目目录分开） |

## 回答纪律

1. **界面与机制两层对应**：讲某个功能时，同时给出用户看得到的入口（菜单位置、按钮、面板）和背后的机制层（落到哪个文件、哪条路径），两层互相指认。只讲一层算没讲清。
2. **同类多路径并列**：同一件事存在多条配置路径时（如 MCP 的文件配置与网关界面），逐条列出并说明各管什么、怎么共存。
3. **事实不确定时先核实**：速查表与 references 之外的事实（尤其是版本演进中的行为），先用工具核实再回答；核实不了就说明不确定，不编造路径、菜单名或配置键。
4. **用户处境分支**：同一问题按用户实际处境展开（例如「接入模型」按订阅 Codex / 订阅 OpenCode / 自有 API key / 自建中转端点分别给出路径），不只回答其中一种。
