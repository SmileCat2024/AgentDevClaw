import { checkProtocolModel } from './protocol-model-runner.mjs';

const scenario = (name, Mode, Recovery, DropAllowed, extra = {}) => ({
  name, constants: { Mode, Recovery, DropAllowed }, checks: ['Exact', 'OwnVisit'], ...extra,
});
checkProtocolModel('MessageSync', [
  scenario('checked-candidate', 'candidate', true, true, { property: 'Converges' }),
  scenario('seq-reset-collision', 'seq-only', true, true, { violation: 'Exact' }),
  scenario('return-to-same-runtime', 'runtime-only', true, true, { violation: 'OwnVisit' }),
  scenario('lost-wakeup-at-last-notice', 'candidate', false, true, { property: 'Converges', temporalFailure: true }),
  scenario('reliable-notices-are-enough', 'candidate', false, false, { property: 'Converges' }),
  scenario('reply-clears-new-dirty', 'clear-on-reply', false, false, { property: 'Converges', temporalFailure: true }),
  scenario('periodic-repair-masks-clear-on-reply', 'clear-on-reply', true, true, { property: 'Converges' }),
]);
