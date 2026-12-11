import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CallStartContext, Context } from '@agentdevjs/core';
import { FileReferenceFeature } from '../src/index.js';

const first = path.resolve('目录', 'a #100% (copy).txt');
const second = path.resolve('other', path.basename(first));
const input: Array<{ path: string; kind?: 'directory' } | null> = [{ path: first }, { path: second }, { path: first }, { path: '../x' }, { path: '\\\\server\\share\\file' }, null];
const folder = path.resolve('目录');
input.push({ path: folder + path.sep, kind: 'directory' }, { path: folder, kind: 'directory' });
const posix = (value: string) => process.platform === 'win32' ? value.replace(/\\/g, '/') : value;

for (const route of ['CallStart', 'queued'] as const) {
  test(`${route} injects the same ordered file pointers and structured references`, () => {
    const records: unknown[][] = [];
    const context = { addSystemMessage: (...args: unknown[]) => records.push(args) } as unknown as Context;
    const agent = { _callIndex: 7 };
    const feature = new FileReferenceFeature();
    if (route === 'queued') feature.onTurnMetadata(input, { context, agent });
    else feature.injectFileReferences({ context, agent, metadata: { 'file-reference': input } } as unknown as CallStartContext);
    assert.equal(records.length, 1);
    const [content, turn, source, tag] = records[0];
    assert.equal(turn, 7);
    assert.equal(source, 'file-reference');
    assert.deepEqual(tag, { kind: 'file-reference', references: [
      { path: posix(first) }, { path: posix(second) }, { path: posix(folder), kind: 'directory' },
    ] });
    assert.deepEqual([...String(content).matchAll(/<([^>]+)>/g)].map(match => fileURLToPath(match[1])), [first, second, folder]);
    assert.match(String(content), /文件夹：<file:/);
    assert.doesNotMatch(String(content), /仅提供位置，不含文件正文或目录内容/);
  });
}

test('malformed metadata does not add a system message', () => {
  const feature = new FileReferenceFeature();
  const context = { addSystemMessage: () => assert.fail('unexpected reminder') } as unknown as Context;
  for (const raw of [undefined, { path: first }, [null, {}, { path: 'https://example.com/file.txt' }, { path: `${first}\0` }]]) {
    feature.onTurnMetadata(raw, { context });
  }
});
