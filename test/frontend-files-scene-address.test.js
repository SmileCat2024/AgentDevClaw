/**
 * 文件面板内容地址（public/src/react-panels/workspace-files/scene-address.ts）
 * 构造与解析的行为钉子（ADR-0060 决策 5 / ADR-0057 请求形状）。
 *
 * 钉什么：只有文件树的栏不进地址（全树形态返回 null）；selected/activePane
 * 与栏对齐；解析按「能恢复多少恢复多少」的宽松口径，形状完全不可用才返回
 * null；文件页签去重收集（调用方按路径重读）。装载路线与 scene-context 相同：
 * 纯 TypeScript 可擦除语法，Node 内建类型擦除直接 import。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSceneAddress, parseSceneAddress } from '../public/src/react-panels/workspace-files/scene-address.ts';

test('构造：含文件页签的栏按序进地址，纯文件树栏剔除，激活栏按列表下标计', () => {
  const address = buildSceneAddress([
    { id: 1, tabs: ['tree', 'a.js'], active: 'a.js' },
    { id: 2, tabs: ['tree'], active: 'tree' },
    { id: 3, tabs: ['b.md'], active: 'b.md' },
  ], 3, 0.62, 'vertical');
  assert.deepEqual(address, {
    type: 'files-scene',
    target: { panes: [['tree', 'a.js'], ['b.md']] },
    params: { selected: ['a.js', 'b.md'], activePane: 1, splitRatio: 0.62, splitDirection: 'vertical' },
  });
});

test('构造：无文件页签（纯文件树现场）返回 null，比例夹取到 0.2–0.8', () => {
  assert.equal(buildSceneAddress([{ id: 1, tabs: ['tree'], active: 'tree' }], 1, 0.5, 'horizontal'), null);
  const clamped = buildSceneAddress([{ id: 1, tabs: ['tree', 'a.js'], active: 'a.js' }], 1, 0.05, 'horizontal');
  assert.equal(clamped.params.splitRatio, 0.2);
});

test('解析：合法地址还原页签结构，选中页签按栏对齐，文件路径去重收集', () => {
  const restored = parseSceneAddress({
    type: 'files-scene',
    target: { panes: [['tree', 'a.js'], ['b.md']] },
    params: { selected: ['a.js', 'b.md'], activePane: 1, splitRatio: 0.7, splitDirection: 'vertical' },
  });
  assert.deepEqual(restored, {
    panes: [
      { id: 1, tabs: ['tree', 'a.js'], active: 'a.js' },
      { id: 2, tabs: ['b.md'], active: 'b.md' },
    ],
    activePaneId: 2,
    splitRatio: 0.7,
    splitDirection: 'vertical',
    filePaths: ['a.js', 'b.md'],
  });
});

test('解析：宽松口径——坏字段逐项回退，只有完全不可用才返回 null', () => {
  // 完全不可用
  assert.equal(parseSceneAddress(null), null);
  assert.equal(parseSceneAddress('x'), null);
  assert.equal(parseSceneAddress({ type: 'other' }), null);
  assert.equal(parseSceneAddress({ type: 'files-scene', target: { panes: [] } }), null);
  assert.equal(parseSceneAddress({ type: 'files-scene', target: { panes: [['tree']] } }), null, '只有文件树不成现场');
  // 缺 params：全部回退默认，结构仍可恢复
  const fallback = parseSceneAddress({ type: 'files-scene', target: { panes: [['tree', 'a.js', 'b.js']] } });
  assert.deepEqual(fallback.panes, [{ id: 1, tabs: ['tree', 'a.js', 'b.js'], active: 'tree' }]);
  assert.equal(fallback.activePaneId, 1);
  assert.equal(fallback.splitRatio, 0.5);
  assert.equal(fallback.splitDirection, 'horizontal');
  assert.deepEqual(fallback.filePaths, ['a.js', 'b.js']);
  // activePane 越界 / 非整数回退 0；selected 非数组回退首签
  const weird = parseSceneAddress({
    type: 'files-scene',
    target: { panes: [['x.js'], ['y.js']] },
    params: { selected: 'nope', activePane: 9, splitRatio: Number.NaN },
  });
  assert.deepEqual(weird.panes.map((pane) => pane.active), ['x.js', 'y.js']);
  assert.equal(weird.activePaneId, 1);
});

test('往返：构造 → 解析还原出等价的现场结构', () => {
  const panes = [
    { id: 1, tabs: ['tree', 'src/index.ts'], active: 'src/index.ts' },
    { id: 2, tabs: ['readme.md'], active: 'readme.md' },
  ];
  const restored = parseSceneAddress(buildSceneAddress(panes, 2, 0.4, 'horizontal'));
  assert.deepEqual(restored.panes, [
    { id: 1, tabs: ['tree', 'src/index.ts'], active: 'src/index.ts' },
    { id: 2, tabs: ['readme.md'], active: 'readme.md' },
  ]);
  assert.equal(restored.activePaneId, 2);
  assert.equal(restored.splitRatio, 0.4);
  assert.equal(restored.splitDirection, 'horizontal');
  assert.deepEqual(restored.filePaths, ['src/index.ts', 'readme.md']);
});
