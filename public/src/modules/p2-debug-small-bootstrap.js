// ESM 装载入口：P2「debug」批次（debug-preflight / debug-mcp）。
//
// 本入口装载的两个模块：
//   1. debug-preflight —— 装配预检面板（状态私有，渲染时才取数；零桥键）。
//   2. debug-mcp      —— MCP 面板（状态经 debugPanel 成对读写；仅 loadMcpInfo
//      一键在桥上，renderMcpPanel 只经 app-ui 的具名 import 消费）。
//
// debug-logs（2 桥键）与 debug-features-hooks（零桥键）由 kernel-entry 装载，
// 见各自头注。
// debug-mcp 的 safePrettyJson 经 window.safePrettyJson 取 debug-logs 的唯一实现
// （不 import、不复制第二份）。
//
// 顶层副作用：debug-preflight 的 data-action 接线（debug-mcp 无动作注册）与
// debug-mcp 的兼容桥（defineKey / claim）。两个面板首屏不存在可达入口：preflight
// 注册元数据既无 icon 也无 order（rail 不建按钮），mcp 无 order（rail-customize
// 挂 rail-custom-hidden 强制屏蔽），且都没有程序化打开方；classic 相关闭包只持有
// 引用、不执行。故不存在「classic 相点击 → 桥键未定义」的窗口，不引入 ready 队列
// 或额外守卫。
//
// 装载接线（index.html / p2-entry.js 属入口 owner）：
//   1. index.html 中 debug-preflight.js / debug-mcp.js 没有 classic 标签；
//   2. p2-entry.js 的批次入口段有
//        import './p2-debug-small-bootstrap.js';
//   3. frontend-script-tags-gate 的 MODULE_ENTRY_IMPORTS 无需新增条目
//      （p2-entry.js 已登记，本文件经它进入 ESM 图）。
import './debug-preflight.js';
import './debug-mcp.js';
