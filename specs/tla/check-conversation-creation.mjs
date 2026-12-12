import { checkProtocolModel } from './protocol-model-runner.mjs';

const checks = ['Unique', 'Continuous', 'CorrectGroup', 'NoFalseFailure', 'NoSteal', 'NoRegression', 'ReadyOnly'];
const probe = (Mode, Entry, violation) => ({ name: Mode, constants: { Mode, Entry, Outcome: 'ready' }, checks: [violation], violation });
const verify = (Entry, Outcome = 'ready') => ({ name: `${Entry}-${Outcome}`,
  constants: { Mode: 'handover', Entry, Outcome }, checks, property: 'Converges' });
checkProtocolModel('ConversationCreation', [
  probe('settle-away', 'create', 'Continuous'), probe('two-owners', 'branch', 'Unique'),
  probe('missing', 'branch', 'NoFalseFailure'), probe('inherit', 'create', 'CorrectGroup'),
  probe('force', 'history', 'NoSteal'), probe('no-fence', 'branch', 'NoRegression'),
  probe('no-correlation', 'create', 'Unique'), probe('viewer-only', 'branch', 'ReadyOnly'),
  verify('create'), verify('branch'), verify('history'), verify('branch', 'failed'), verify('history', 'failed'),
]);
