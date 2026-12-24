/**
 * 桥键审计的内联事件通道（scripts/frontend-bridge/scan.mjs）。
 *
 * 内联事件属性里的函数名在事件触发时按全局作用域解析，也就是从 window 上取桥键。
 * 这类引用写在字符串里，只有这条通道能数到。通道一旦失效，只被内联事件属性使用的键
 * 会被判成零引用，删掉注册后交互在用户操作时才报错，测试不会变红。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectInlineEvent, scanInlineHandlers } from '../scripts/frontend-bridge/scan.mjs';

const literal = (value) => ({ type: 'Literal', value });
const template = (...cooked) => ({
  type: 'TemplateLiteral',
  quasis: cooked.map((text) => ({ value: { cooked: text } })),
});
const collect = (node) => {
  const bag = {};
  collectInlineEvent(node, bag);
  return bag;
};

test('字符串字面量：内联事件属性里的调用按名字记一次', () => {
  const bag = collect(literal(' draggable="true" ondragstart="onPhSessionDragStart(event, this)" data-x="'));
  assert.deepEqual(bag, { onPhSessionDragStart: 1 });
});

test('同一个属性值里带 window. 前缀的调用只记一次', () => {
  const bag = collect(literal('<button onclick="window.resetAssemblyDraft()" type="button">'));
  assert.deepEqual(bag, { resetAssemblyDraft: 1 });
});

test('模板字面量：属性值跨过插值时仍能识别', () => {
  const bag = collect(template('<button onclick="deleteThing(', ')">'));
  assert.deepEqual(bag, { deleteThing: 1 });
});

test('一段模板里有多个内联事件属性时逐个计数，包括值从插值之后才开始的属性', () => {
  const bag = collect(template('<div onpointerdown="onPinDown(event, this)" onpointerup="', 'onPinUp(event)">'));
  assert.deepEqual(bag, { onPinDown: 1, onPinUp: 1 });
});

test('弯引号写的属性不算引用：浏览器同样不把它当属性', () => {
  const bag = collect(literal('<button class=\u201dworkspace-action\u201d onclick=\u201dwindow.resetAssemblyDraft()\u201d>'));
  assert.deepEqual(bag, {});
});

test('scanInlineHandlers：同一属性里两个不同名字各记一次', () => {
  const bag = {};
  scanInlineHandlers('<a onclick="window.prepare(event); run(event)">', bag);
  assert.deepEqual(bag, { prepare: 1, run: 1 });
});
