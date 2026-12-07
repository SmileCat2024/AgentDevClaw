// Local operator interface, not an agent tool or a network endpoint. Access
// is governed by the OS permissions on the Coder workspace and its ledger.
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { openCoderJobLedger } from '../server/coder-job-ledger.js';

const usage = 'Usage: node scripts/coder-job-review.mjs <data-dir> list\n'
  + '       node scripts/coder-job-review.mjs <data-dir> show <jobId>\n'
  + '       node scripts/coder-job-review.mjs <data-dir> resolve <jobId> <review.json>\n'
  + '       node scripts/coder-job-review.mjs <data-dir> resolve-followup <jobId> <review.json>\n'
  + '       node scripts/coder-job-review.mjs <data-dir> attest-stopped <jobId> <evidence.json>';
const writeActions = new Set(['resolve', 'resolve-followup', 'attest-stopped']);

function main([dataDir, action, jobId, reviewPath, ...extra]) {
  if (!dataDir || extra.length || (action === 'list' ? jobId !== undefined
    : action === 'show' ? !jobId || reviewPath !== undefined
    : !writeActions.has(action) || !jobId || !reviewPath)) throw new Error(usage);
  const workspace = join(resolve(dataDir), 'workspaces', 'coder');
  if (!existsSync(join(workspace, 'jobs.db'))) throw new Error('No Coder job ledger in the specified data directory.');
  // The host owns migrations; an operator inspection must never upgrade a live ledger.
  const ledger = openCoderJobLedger(workspace, { migrate: false });
  try {
    if (action === 'list') return ledger.listNeedingReview();
    const job = ledger.get(jobId);
    if (!job) throw new Error('Unknown Coder job ID.');
    if (action === 'show') return { job, slot: ledger.inspectExecution(job.targetThreadId),
      drain: ledger.executionDrain(job.targetThreadId), executionReports: ledger.listExecutionReports(jobId) };
    const { operatorId, outcome, report, evidence, stopped } = JSON.parse(readFileSync(reviewPath, 'utf8'));
    if (stopped !== true) throw new Error('须明确确认旧轮次及其后台工作已经退出。');
    if (action === 'attest-stopped') return ledger.attestExecutionStopped({ jobId, operatorId, evidence });
    if (action === 'resolve-followup') return ledger.resolveFollowup({ jobId, operatorId, evidence });
    return ledger.resolveExecution({ jobId, operatorId, outcome, report, evidence });
  } finally {
    ledger.close();
  }
}

try { console.log(JSON.stringify(main(process.argv.slice(2)), null, 2)); }
catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
