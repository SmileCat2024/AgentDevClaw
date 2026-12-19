// Windows「电源节流」(EcoQoS) 控制：runtime 是交互式启动的，应始终请求高性能执行。
//
// 背景（2026-12-19 实测，见 ADR 或调查记录）：Windows 会按自身策略把进程降速（EcoQoS）。
// 强制 EcoQoS 下同一份源码的模块加载 230ms → 1200ms、文件 open 30µs → 250µs、
// 纯计算吞吐降到约 1/4——与排查中出现的「runtime 启动慢 3~4 倍、时快时慢」一致。
// 通过 SetProcessInformation(ProcessPowerThrottling) 显式请求「高性能」(ControlMask=1,
// StateMask=0) 可避免被自动节流。
//
// Node 没有直接调用 Win32 API 的能力，经由一个随仓库分发的极小 native 辅助程序执行
// （server/runtime-executor/bin/win32-qos-set.c，用 MSVC 编译）；调用是一次性异步
// spawn，失败与超时都不影响 runtime 启动。

import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HELPER_SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), 'bin', 'win32-qos-set.exe');

// undefined = 未解析；null = 不可用（缺文件等），后续调用直接跳过
let helperPath;

/** 返回可执行 helper 的路径（复制到临时目录后的副本），不可用时返回 null。 */
export function resolveHelperPath() {
  if (helperPath !== undefined) return helperPath;
  try {
    // 仓库目录可能带 Low 完整性标签（其下新建文件继承）。低完整性进程调 OpenProcess
    // 会被拒绝（err 5），所以复制到用户临时目录再执行，确保以当前完整性运行。
    const dst = path.join(tmpdir(), `agentdev-qos-set-${process.env.USERNAME || 'user'}.exe`);
    const src = statSync(HELPER_SRC);
    const dstStat = existsSync(dst) ? statSync(dst) : null;
    if (!dstStat || dstStat.size !== src.size || dstStat.mtimeMs < src.mtimeMs) {
      copyFileSync(HELPER_SRC, dst);
    }
    helperPath = dst;
  } catch {
    helperPath = null;
  }
  return helperPath;
}

/** 请求指定 pid 的进程使用高性能执行（尽力而为，不抛错、不等待）。 */
export function requestHighPerformance(pid) {
  if (process.platform !== 'win32') return;
  const target = Number(pid);
  if (!Number.isInteger(target) || target <= 0) return;
  const helper = resolveHelperPath();
  if (!helper) return;
  try {
    execFile(helper, [String(target)], () => {});
  } catch {
    // 尽力而为
  }
}
