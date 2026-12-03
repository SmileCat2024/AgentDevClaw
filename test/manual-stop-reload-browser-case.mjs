import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createManualStopService } from '../server/manual-stop-service.js';

// Production page and click/boot paths, with controlled transport backed by
// the real stop service. Drop the response only after the ledger has committed.
export async function checkManualStopReload(browser, url) {
  const root = mkdtempSync(join(tmpdir(), 'claw-stop-reload-'));
  const host = createManualStopService(root);
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const runtimeId = 'rt-b';
  const routePath = `/api/agents/${runtimeId}/manual-stop`;
  const binding = host.bind({ agentId: 'programming-helper', selectedSessionId: 's2', viewerAgentId: runtimeId },
    'original-instance', { threadId: 'wt-browser-continuity', headGeneration: 1 });
  const turnId = 'original-turn';
  const target = { ...binding, turnId };
  const execution = (action, fields) => host.execution({ ...binding, action, turnId, ...fields });
  assert.equal(execution('permit', { segment: 1 }), 'permitted');
  const inbox = host.mailbox(runtimeId, { runtimeInstanceId: binding.runtimeInstanceId, workSessionId: binding.sessionId,
    threadId: 'wt-browser-continuity', headGeneration: 1 });
  const before = inbox.submit({ text: 'queued before stop' });
  let active = true;
  let firstReceipt;
  let after;
  let receiptVisible = false;
  const posted = [];
  try {
    await page.route(`**/api/agents/${runtimeId}/notification`, route => route.fulfill({ json: active
      ? { callActive: true, stopTarget: target, runtime: { callActive: true, callStartedAt: 100 } }
      : { callActive: false, runtime: { callActive: false } } }));
    await page.route(`**${routePath}`, route => {
      const req = route.request();
      const body = req.postDataJSON();
      posted.push({ body, key: req.headers()['x-idempotency-key'] });
      if (body.query && !receiptVisible) {
        return route.fulfill({ status: 404, json: { ok: false, code: 'stop_target_or_receipt_not_found' } });
      }
      const receipt = body.query ? host.read(runtimeId, body.operationId, body.target)
        : host.submit(runtimeId, body.operationId, body.target);
      if (!firstReceipt && !body.query) {
        firstReceipt = receipt;
        after = inbox.submit({ text: 'queued after stop' });
        return route.abort('connectionreset');
      }
      return route.fulfill({ json: { ok: true, receipt } });
    });
    await page.goto(`${url}/?sse=0`);
    await page.locator(`[data-agent-id="${runtimeId}"]`).click();
    const stop = page.locator('#persistent-action-btn.is-stop');
    const failed = page.waitForEvent('requestfailed', req => req.url().endsWith(routePath));
    await stop.click();
    await failed;
    assert.equal(posted.length, 1);
    assert.deepEqual(firstReceipt.cancelledInputIds, [before.id]);

    // Leave the old turn active during the first query: a fresh stop would
    // take another cutoff and cancel the input queued after the original stop.
    await page.reload();
    const check = page.getByRole('button', { name: /查询回执|Check receipt/ });
    await check.waitFor();
    const original = posted[0];
    const query = { ...original, body: { ...original.body, query: true } };
    assert.deepEqual(posted, [original, query], 'a missing receipt must not resubmit a stop');
    assert.equal(host.inputResult(binding, after.id).status, 'pending');

    // The manual query must still work after the original turn ends.
    execution('finish', { outcome: { status: 'cancelled' } });
    active = false;
    receiptVisible = true;
    await check.click();
    await page.getByText(/已找回停止回执|Stop receipt recovered/).waitFor();
    await page.getByText(/取消 1 条排队输入|1 queued input\(s\) cancelled/).waitFor();
    await page.getByText(/原轮结局：已取消|Original turn outcome: cancelled/).waitFor();
    assert.deepEqual(posted, [original, query, query]);
    assert.equal(original.body.operationId, original.key);
    assert.deepEqual(original.body.target, target);
    assert.equal(host.inputResult(binding, after.id).status, 'pending');
    assert.deepEqual(errors, []);
    console.log('Manual stop reload browser check: missing receipt stayed unconfirmed; original receipt recovered without cancelling later input');
  } finally {
    await page.close();
    host.close();
    rmSync(root, { recursive: true, force: true });
  }
}
