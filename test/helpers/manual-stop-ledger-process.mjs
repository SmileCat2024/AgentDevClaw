import { openManualStopLedger } from '../../server/manual-stop-ledger.js';

const [filename, cut, scope, target] = process.argv.slice(2);
const ledger = openManualStopLedger(filename);
if (cut === 'after') ledger.submitStop(scope, 'op', JSON.parse(target));
// Stay alive without closing SQLite. This synchronization message is not a
// stop receipt; the parent must recover the decision from the database.
process.on('message', () => {});
process.send('kill');
