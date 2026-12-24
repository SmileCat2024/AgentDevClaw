/*
 * 把目标进程的 Windows「电源节流」状态设为高性能（ControlMask=1, StateMask=0）。
 * 用法：
 *   win32-qos-set.exe <pid>           设置后退出（0=成功）
 *   win32-qos-set.exe --query <pid>   输出 "control=<n> state=<n>" 后退出
 * 由 server/runtime-executor/windows-power-qos.js 在 runtime spawn 后异步调用。
 */
#include <windows.h>
#include <stdio.h>
#include <stdlib.h>

int wmain(int argc, wchar_t **argv) {
  int query = 0;
  int i = 1;
  if (argc >= 2 && argv[1][0] == L'-' && argv[1][1] == L'-') { query = 1; i = 2; }
  if (argc <= i) return 2;
  DWORD pid = (DWORD)_wtoi(argv[i]);
  if (pid == 0) return 2;

  HANDLE h = OpenProcess(PROCESS_SET_INFORMATION | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (!h) h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (!h) h = OpenProcess(PROCESS_ALL_ACCESS, FALSE, pid);
  if (!h) return 3;

  PROCESS_POWER_THROTTLING_STATE s;
  ZeroMemory(&s, sizeof(s));
  s.Version = PROCESS_POWER_THROTTLING_CURRENT_VERSION;
  if (query) {
    if (!GetProcessInformation(h, ProcessPowerThrottling, &s, sizeof(s))) { CloseHandle(h); return 4; }
    wprintf(L"control=%lu state=%lu\n", (unsigned long)s.ControlMask, (unsigned long)s.StateMask);
    CloseHandle(h);
    return 0;
  }
  s.ControlMask = PROCESS_POWER_THROTTLING_EXECUTION_SPEED;
  s.StateMask = 0;
  BOOL ok = SetProcessInformation(h, ProcessPowerThrottling, &s, sizeof(s));
  CloseHandle(h);
  return ok ? 0 : 4;
}
