import { checkProtocolModel } from './protocol-model-runner.mjs';

// TLC 遇到第一个被违反的不变式就停，所以「应当出反例」与「应当完整探索」分开声明：
// 前者只放应当被击穿的那一条，后者放该方案下应当成立的全部不变式。
// 各方案的取舍与结论见 README.md「看板读缓存」一节。
// 规模：两个读方、两次写入、没有外部修改方。带外部修改方时交错数增长很快，
// 缩到一个读方、一次外部修改才能在 60 秒内完整探索。
const ownWritesOnly = (Mode) => ({ Mode, External: false, ReaderCount: 2, MaxWrites: 2, MaxExt: 0 });
const withExternal = (Mode) => ({ Mode, External: true, ReaderCount: 1, MaxWrites: 2, MaxExt: 1 });

checkProtocolModel('BoardReadCache', [
  // 修复前（写后摘条目，读取不校验）：读方在写入完成后把内容放回缓存，条目一直留着。
  { name: 'baseline-stale', constants: ownWritesOnly('unvalidated'),
    checks: ['NoStaleEntrySurvivesWrite'], violation: 'NoStaleEntrySurvivesWrite' },
  { name: 'baseline-safe', constants: ownWritesOnly('unvalidated'), checks: ['TypeOK', 'NoBadRead'] },

  // 只读后复核文件戳：复核的物理完成与读方续体之间还能让出，写入的改名可以落在其间。
  { name: 'restat-only-stale', constants: ownWritesOnly('restat'),
    checks: ['NoStaleEntrySurvivesWrite'], violation: 'NoStaleEntrySurvivesWrite' },
  { name: 'restat-only-safe', constants: ownWritesOnly('restat'),
    checks: ['TypeOK', 'NoBadRead', 'EntryTruthfullyLabeled'] },

  // 只看「写入进行中」标志：读取起点早于写入、放回晚于写入完成的读方看不到标志。
  { name: 'inflight-flag-stale', constants: ownWritesOnly('flag'),
    checks: ['NoStaleEntrySurvivesWrite'], violation: 'NoStaleEntrySurvivesWrite' },
  { name: 'inflight-flag-safe', constants: ownWritesOnly('flag'), checks: ['TypeOK', 'NoBadRead'] },

  // 写入代际校验（采用的方案）。
  { name: 'generation', constants: ownWritesOnly('generation'),
    checks: ['TypeOK', 'NoBadRead', 'NoStaleEntrySurvivesWrite'] },
  // 更强的探针：改名已物理完成而写方续体未执行时，读方会放回一条标注失实的条目，
  // 写方续体一执行就摘掉，且命中它读到的仍是磁盘当前内容（上一行 NoBadRead）。
  { name: 'generation-label-probe', constants: ownWritesOnly('generation'),
    checks: ['EntryTruthfullyLabeled'], violation: 'EntryTruthfullyLabeled' },

  // 加入外部修改方：外部修改留下的条目本类观察不到，只能等下次读取自愈。
  // 修复目标因此收窄为「本类写入不留失效条目」；无条件的那条仍被外部修改击穿。
  { name: 'generation-external', constants: withExternal('generation'),
    checks: ['TypeOK', 'NoBadRead', 'NoOwnWriteLeavesStaleEntry'] },
  { name: 'generation-external-unconditional', constants: withExternal('generation'),
    checks: ['NoStaleEntrySurvivesWrite'], violation: 'NoStaleEntrySurvivesWrite' },

  // 对 generation 的两种变异：两条写后动作缺一不可。
  { name: 'mutation-no-drop', constants: ownWritesOnly('no-drop'),
    checks: ['NoStaleEntrySurvivesWrite'], violation: 'NoStaleEntrySurvivesWrite' },
  { name: 'mutation-no-bump', constants: ownWritesOnly('no-bump'),
    checks: ['NoStaleEntrySurvivesWrite'], violation: 'NoStaleEntrySurvivesWrite' },
]);
