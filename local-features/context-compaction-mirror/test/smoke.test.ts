/**
 * ContextCompactionMirrorFeature smoke test (node:test format)
 *
 * Validates that the feature disables every registered tool during context
 * construction (base phase).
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

    await feature.disableAllToolsOnConstruct({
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
});
