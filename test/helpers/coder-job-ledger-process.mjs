import { DatabaseSync } from 'node:sqlite';
import { openCoderJobLedger } from '../../server/coder-job-ledger.js';

const [dir, operation, payload = '{}', cut] = process.argv.slice(2);
const ledger = openCoderJobLedger(dir);
if (cut) {
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (sql) {
    if (sql !== 'COMMIT') return exec.call(this, sql);
    if (cut === 'after') exec.call(this, sql);
    // Block after telling the parent that it can terminate this process.
    // No production fault hook or graceful database close runs at the cut.
    process.send('cut');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  };
}
process.once('message', () => {
  let response;
  try {
    const input = JSON.parse(payload);
    response = { value: operation === 'settleFollowup' ? ledger.settleFollowup(...input) : ledger[operation](input) };
  }
  catch (error) { response = { code: error.code, error: error.message }; }
  ledger.close();
  process.send(response, () => process.disconnect());
});
process.send('ready');
