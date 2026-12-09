// ESM 装载入口：P2 批次 W2-11「调试总览与功能深面板」。
//
// 本批次装载 debug-overview.js（ESM，1 桥键 / 1 域认领）。debug-features-hooks.js
// 由 kernel-entry 装载（零桥键，入口全部经具名 import 消费）。
//
// 顶层求值面：debug-overview 的顶层语句只有
//   - KernelState.defineKey / claim（openRepositoryPackageDetails 一键 +
//     debug-overview 域认领；其余入口只剩命名导出）
//   - window.ClawFW.actions.registerMany（data-action 接线）
//   - 模块级常量（lifecycleDocs 与词表）
// 全部在 deferred ESM 相执行，位于全部 classic 脚本之后、DOMContentLoaded 之前；
// 该键在 classic 相与首屏同步链上没有读写点。
//
// 装载接线（index.html 与 p2-entry.js 属入口 owner，本批不自行接线）：
//   1. index.html 中 debug-overview.js 没有 classic 标签。
//   2. p2-entry.js 的批次入口段有
//        import './p2-w2-11-debug-deep-bootstrap.js'; // 第二波 11：调试总览面板
//   3. frontend-script-tags-gate 的 MODULE_ENTRY_IMPORTS 无需新增条目
//      （p2-entry.js 已登记，本文件经它进入 ESM 图）。
//
// 撤除：P3 index.html 收敛到 module 入口 + 悬置域后，本文件随批次清单合并删除。
import './debug-overview.js';
