import { checkProtocolModel } from './protocol-model-runner.mjs';

// 接续换棒时「已投递指令」处置规则的对照检查。
//
//   board      只看看板轮次事件（2026-11-11 引入、11-26 之前的行为）
//   augmented  看板事件 + 保存记录里的正向证据（竞态修复后的行为）
//   proposed   保存记录为准（拟议规则）
//
// 预期出现反例的场景是探针，不是生产正确性通过项。
// 运行：node specs/tla/check-succession-rule.mjs

const identity = { Kind: 'user', Capable: true, SnapOK: true, BoardOK: true, Marker: true,
  NaiveReminder: false, ReminderReceipt: false, CanResolve: false, LiveCheck: false, Evict: true };
const reminder = { ...identity, Kind: 'reminder', Rule: 'proposed', NextRule: 'proposed' };
const safety = ['TypeOK', 'SoundTaken', 'NoNoticeForRecorded', 'HandoverOnlyIfNotTakenOver',
  'HandoverNeedsFullEvidence', 'NoNoticeForProcessed', 'NoCommitWhenStopFailed'];
const without = (list, ...drop) => list.filter(item => !drop.includes(item));
const backlog = 'NoStaleOpenRecorded NoStaleOpenNeverEntered';

checkProtocolModel('SuccessionRule', [
  // 一、只看看板：轮次开始事件被当成已接管；结束事件迟到时已处理的指令被通知
  { name: 'board-rule-unsound-taken', constants: { ...identity, Rule: 'board', NextRule: 'board' },
    checks: ['TypeOK', 'SoundTaken'], violation: 'SoundTaken' },
  { name: 'board-rule-false-notice', constants: { ...identity, Rule: 'board', NextRule: 'board' },
    checks: ['TypeOK', 'NoNoticeForRecorded'], violation: 'NoNoticeForRecorded' },

  // 二、看板 + 保存记录正向证据：不再误通知，但开始事件与「看板称已处理、记录里没有」仍被当成已接管
  { name: 'augmented-unsound-taken', constants: { ...identity, Rule: 'augmented', NextRule: 'augmented' },
    checks: ['TypeOK', 'SoundTaken'], violation: 'SoundTaken' },
  { name: 'augmented-rest', constants: { ...identity, Rule: 'augmented', NextRule: 'augmented' },
    checks: without(safety, 'SoundTaken') },

  // 三、保存记录为准
  { name: 'proposed', constants: { ...identity, Rule: 'proposed', NextRule: 'proposed' }, checks: safety },
  { name: 'proposed-without-marker', constants: { ...identity, Rule: 'proposed', NextRule: 'proposed', Marker: false },
    checks: ['TypeOK', 'HandoverOnlyIfNotTakenOver'], violation: 'HandoverOnlyIfNotTakenOver' },
  // 这一切棒不带输入身份：只能看轮次结束事件；结束事件迟到时仍会通知
  { name: 'proposed-legacy-bar', constants: { ...identity, Rule: 'proposed', NextRule: 'proposed', Capable: false },
    checks: without(safety, 'NoNoticeForProcessed') },
  { name: 'proposed-legacy-bar-race-residual', constants: { ...identity, Rule: 'proposed', NextRule: 'proposed', Capable: false },
    checks: ['TypeOK', 'NoNoticeForProcessed'], violation: 'NoNoticeForProcessed' },
  { name: 'proposed-snapshot-unreadable', constants: { ...identity, Rule: 'proposed', NextRule: 'proposed', SnapOK: false }, checks: safety },
  { name: 'proposed-board-unreadable', constants: { ...identity, Rule: 'proposed', NextRule: 'proposed', BoardOK: false }, checks: safety },

  // 四、提醒类：以系统消息进入，没有逐条身份
  { name: 'reminder-naive-reissue', constants: { ...reminder, NaiveReminder: true },
    checks: ['TypeOK', 'HandoverOnlyIfNotTakenOver'], violation: 'HandoverOnlyIfNotTakenOver' },
  { name: 'reminder-guarded', constants: { ...reminder, NaiveReminder: false },
    checks: without(safety, 'NoNoticeForProcessed') },
  { name: 'reminder-race-residual', constants: { ...reminder, NaiveReminder: false },
    checks: ['TypeOK', 'NoNoticeForProcessed'], violation: 'NoNoticeForProcessed' },
  { name: 'reminder-with-receipt', constants: { ...reminder, NaiveReminder: true, ReminderReceipt: true }, checks: safety },

  // 五、活性：未结清记录能否收敛
  { name: 'no-resolution-notices-forever', constants: { ...identity, Rule: 'proposed', NextRule: 'proposed',
      LiveCheck: true, Evict: false }, checks: ['TypeOK'], property: 'EventuallyAlwaysClosed', temporalFailure: true },
  { name: 'with-resolution-settles', constants: { ...identity, Rule: 'proposed', NextRule: 'proposed',
      LiveCheck: true, Evict: false, CanResolve: true }, checks: ['TypeOK'], property: 'EventuallyAlwaysClosed' },
  { name: 'backlog-closes-after-upgrade', constants: { ...identity, Rule: 'board', NextRule: 'proposed',
      LiveCheck: true, Evict: false }, checks: ['TypeOK'], property: backlog },
  { name: 'backlog-without-handover-stays', constants: { ...identity, Rule: 'board', NextRule: 'augmented',
      LiveCheck: true, Evict: false }, checks: ['TypeOK'], property: backlog, temporalFailure: true },
]);
