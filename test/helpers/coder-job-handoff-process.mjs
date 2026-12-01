import { join } from 'node:path';
import { openCoderJobLedger } from '../../server/coder-job-ledger.js';
import { createCoderJobThreadHandoff } from '../../server/coder-job-thread-handoff.js';
import { commitThreadHead } from '../../server/thread-control/thread-integration.js';
import { makeThreadEnv } from '../t007-helpers.js';

const [baseDir, threadId, cut] = process.argv.slice(2);
const { core, board } = makeThreadEnv({ baseDir, suffix: 'threads' });
const ledger = openCoderJobLedger(join(baseDir, 'coder'));
const coderJobHandoff = createCoderJobThreadHandoff({ core, ledger });

try {
  await core.beginSessionHandoff({ threadId, fromSessionId: 'first', reason: 'manual' });
  await coderJobHandoff.seal({ threadId, fromSessionId: 'first', toSessionId: 'second',
    handoffId: 'crash-handoff', successorIdentity: 'next-runtime' });
  if (cut === 'after-head-commit') {
    await commitThreadHead({ core, board, agentId: 'coder', threadId, fromSessionId: 'first',
      toSessionId: 'second', coderJobHandoff });
  }
  process.send({ cut });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
} catch (error) {
  ledger.close();
  process.send({ error: error.message, code: error.code }, () => process.disconnect());
  process.exitCode = 1;
}
