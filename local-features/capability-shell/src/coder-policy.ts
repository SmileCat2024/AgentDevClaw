/**
 * coder_shell 策略声明（ticket 034；new-session 动词 ticket 035）
 *
 * 领域 shell = 033 基座的一CapabilityShellPolicy + adapter map。
 * v1 动词表 9 个，adapter 直调 /protoclaw/threads* 与 /protoclaw/prebuilt_sessions
 * （无鉴权层，同机回环）。
 *
 * advance / resume 不入表：rotation_failed 场景输出结构化指引，人工介入
 * （与技能故障表一致）。send 后台监视，watch 登记一次性待命。
 */

import type { CapabilityShellPolicy } from './types.js';

export const CODER_SHELL_NAME = 'coder_shell';

export const CODER_SHELL_DESCRIPTION = [
  '调度 Coder 智能体（无人值守编码子代理）：按工单创建线程、派发并后台监视、收口归档。send 快速返回，watch 表达待命，重要事件自动通知。',
  '仅当用户明确要求委派、后台执行或并行处理多项任务时使用本工具；用户的任务默认由你自己完成。“深入、彻底、调研、审查”等深度要求不构成委派理由。',
  '首次使用或遇到拒绝报文时，先用 invoke_skill 激活 claw-coder-dispatch 技能——它是本工具的权威用法手册（何时委派、动词用法、参数语义、调度纪律与故障处置）。',
  '核心不变量：一个工单一个线程；有文件交集的工单串行；发送成功不等于执行开始；',
  '以证据判定完成；绝不覆盖其他会话的工作（禁 reset/clean/checkout 覆盖）；默认不让 coder 自行 push。',
].join('\n');

/**
 * 动词表（v1，10 个）。send 的幂等键为必填位置参数（缺失在参数校验道拒绝）；
 * 超时唯一闸门 = Tool.timeout 契约，动词表不承载任何时间 flag。
 */
export function createCoderShellPolicy(): CapabilityShellPolicy {
  return {
    name: CODER_SHELL_NAME,
    description: CODER_SHELL_DESCRIPTION,
    verbs: {
      'new-session': {
        description: '创建 Coder 会话并自动建线；目标工作目录必填。先用 runtime-policy 查询用户批准的模式，再显式指定 --runtime-mode=standard 或 container。',
        params: [
          { name: 'agentId', kind: 'literal' },
          { name: 'directory', kind: 'literal' },
          { name: 'title', kind: 'literal', required: false },
        ],
        flags: ['--runtime-mode='],
        usage: "new-session coder <目标工作目录> ['标题'] --runtime-mode=standard|container",
        adapter: { key: 'threads:new-session' },
      },
      'runtime-policy': {
        description: '查询用户批准的 Coder 运行模式；自主选择时派遣方必须在 new-session 指令中选 standard 或 container',
        params: [],
        usage: 'runtime-policy',
        adapter: { key: 'threads:runtime-policy' },
      },
      'create': {
        description: '为已存在的 Coder 会话创建工作线程（返回 threadId；无可用会话时先用 new-session）。agentId 恒为 coder（ADR-0025 独立 APP 寻址）',
        params: [
          { name: 'agentId', kind: 'literal' },
          { name: 'sessionId', kind: 'literal' },
          { name: 'title', kind: 'literal', required: false },
        ],
        usage: "create coder <sessionId> ['标题']",
        adapter: { key: 'threads:create' },
      },
      'send': {
        description: '提交指令后立即返回：默认本轮等待结果，--dispatch-only 本轮不等待。幂等键必填，提交成功不等于业务完成',
        params: [
          { name: 'threadId', kind: 'literal' },
          { name: 'idempotencyKey', kind: 'literal' },
          { name: 'text', kind: 'literal' },
        ],
        flags: ['--dispatch-only'],
        usage: "send <threadId> <idempotencyKey> '<指令文本>' [--dispatch-only]"
          + "（目标线程上有本会话尚未结束的工单时，这条指令作为它的追加指令）",
        adapter: { key: 'threads:send' },
      },
      'watch': {
        description: '默认观察每线程最近一次派发，登记一次性待命后快速返回；目标已结束则直接返回结果。--command 精确选择历史提交',
        params: [{ name: 'threadId', kind: 'literal', variadic: true }],
        flags: ['--command='],
        usage: 'watch <threadId> [threadId...] [--command=<commandId>]',
        adapter: { key: 'threads:watch' },
      },
      'result': {
        description: '取线程最新回复全文；多轮回复时附全部轮次索引，--turn=N 取指定轮最后一条回复全文',
        params: [{ name: 'threadId', kind: 'literal' }],
        flags: ['--turn='],
        usage: 'result <threadId> [--turn=N]',
        adapter: { key: 'threads:result' },
      },
      'list': {
        description: '列出工作线程：默认按最近活动倒序取 10 条非终态线程（归档/关闭不出现在默认结果）；--status / --dir / --title / --failed 过滤，-n 调整条数（0=不限），--all 含终态线程',
        params: [
          { name: 'agentId', kind: 'literal', required: false },
        ],
        flags: ['--all', '--failed', '--status=', '--dir=', '--title=', '-n=', '--limit='],
        usage: "list [agentId] [--status=executing,pending-commands,idle,archived,closed] [--dir=/项目目录] [--title=关键字] [-n=条数] [--all] [--failed]",
        adapter: { key: 'threads:list' },
      },
      'show': {
        description: '查看线程详情（含事件尾摘要）',
        params: [
          { name: 'threadId', kind: 'literal' },
        ],
        usage: 'show <threadId>',
        adapter: { key: 'threads:show' },
      },
      'archive': {
        description: '归档线程（归档即打断收纳；已归档拒绝新指令）',
        params: [
          { name: 'threadId', kind: 'literal' },
        ],
        usage: 'archive <threadId>',
        adapter: { key: 'threads:archive' },
      },
      'unarchive': {
        description: '取消归档（runtime 不会自动启动，需重新投递指令唤醒）',
        params: [
          { name: 'threadId', kind: 'literal' },
        ],
        usage: 'unarchive <threadId>',
        adapter: { key: 'threads:unarchive' },
      },
      'deliver': {
        description: '恢复闸重投 pending 指令（runtime 不在时自动唤起再投）',
        params: [
          { name: 'threadId', kind: 'literal' },
        ],
        usage: 'deliver <threadId>',
        adapter: { key: 'threads:deliver' },
      },
      'resume-rotation': {
        description: '对会话接力失败（rotation_failed）的线程重做一次上下文接续：'
          + '执行体与自动接续同一链路（策略解析一致），成功后线程回到 open；'
          + '接续本身可能再次失败，返回 applied=false 并带 reason/stage',
        params: [
          { name: 'threadId', kind: 'literal' },
        ],
        usage: 'resume-rotation <threadId>',
        adapter: { key: 'threads:resume-rotation' },
      },
    },
    // 不同线程的控制面操作允许并行；监视按指令身份隔离。
    parallelizable: true,
    // 显式排除动词的结构化指引
    unknownVerbHints: {
      'advance': 'advance 不在 coder_shell 动词表内：head 推进由接续链路独占。'
        + '接续失败（rotation_failed）用 resume-rotation 重做一次接力，'
        + '先 show 查看 stage 判断卡点，不要重发施工指令。',
      'resume': 'resume 不在 coder_shell 动词表内：看板执行域的 resume 不经 shell 派发。'
        + '会话接力失败（rotation_failed）请用 resume-rotation <threadId>。',
    },
  };
}
