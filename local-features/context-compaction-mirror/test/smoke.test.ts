/**
 * ContextCompactionMirrorFeature smoke test (node:test format)
 *
 * Validates that the feature disables all tools during context construction
 * (base phase) and does not touch them after the armed flag is consumed.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ContextCompactionMirrorFeature } from '../src/index.js';

describe('ContextCompactionMirrorFeature', () => {

  it('should disable all tools during context construction', async () => {
    const disabled: string[] = [];
    const feature = new ContextCompactionMirrorFeature();

    await feature.onInitiate({
      logger: { info() {} },
    } as any);

    await feature.disableAllToolsOnFirstCall({
      agent: {
        getTools() {
          return {
            getEntries() {
              return [
                { tool: { name: 'read_file' } },
                { tool: { name: 'shell_exec' } },
              ];
            },
            disable(name: string) {
              disabled.push(name);
              return true;
            },
          };
        },
      },
    } as any);

    assert.equal(disabled.length, 2);
    assert.ok(disabled.includes('read_file'));
    assert.ok(disabled.includes('shell_exec'));
  });

  it('should NOT disable tools again after armed is consumed', async () => {
    const disabled: string[] = [];
    const feature = new ContextCompactionMirrorFeature();

    await feature.onInitiate({
      logger: { info() {} },
    } as any);

    const ctx = {
      agent: {
        getTools() {
          return {
            getEntries() {
              return [{ tool: { name: 'late_tool' } }];
            },
            disable(name: string) {
              disabled.push(name);
              return true;
            },
          };
        },
      },
    } as any;

    await feature.disableAllToolsOnFirstCall(ctx);
    assert.equal(disabled.length, 1);
    disabled.length = 0;

    await feature.disableAllToolsOnFirstCall(ctx);
    assert.equal(disabled.length, 0);
  });
});
