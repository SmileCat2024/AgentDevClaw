/**
 * 文件面板现场上下文事件源（public/src/react-panels/workspace-files/scene-context.js）行为钉子。
 *
 * 钉什么：现场上下文的监听必须绑在宿主交给面板的容器上。宿主（app-ui.js 的 files
 * 面板）在 mountBody 的容器上分发 claw:files-scene-context 且不开冒泡；历史缺陷是
 * React 面板把监听挂在 window 上，身份更新到不了面板内部。
 * 同时钉住补投语义：监听先于 React 订阅注册，订阅前到达的上下文要在订阅时补投。
 *
 * 装载路线：直接引入面板装配层使用的轻量事件源；容器替身使用 Node EventTarget。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { createSceneContextSource } from '../public/src/react-panels/workspace-files/scene-context.js';

const EVENT = 'claw:files-scene-context';

function dispatchSceneContext(target, detail) {
  target.dispatchEvent(new CustomEvent(EVENT, { detail }));
}

test('容器上分发的现场上下文送达已订阅的监听', () => {
  const host = new EventTarget();
  const source = createSceneContextSource(host);
  const received = [];
  source.subscribe(next => received.push(next));

  dispatchSceneContext(host, { identity: { agentId: 'programming-helper', sessionId: 's1' }, instanceKey: 'files@thread:programming-helper:t1' });

  assert.deepEqual(received, [{ identity: { agentId: 'programming-helper', sessionId: 's1' }, instanceKey: 'files@thread:programming-helper:t1' }]);
});

test('订阅前到达的上下文在订阅时补投，且只补最新一份', () => {
  const host = new EventTarget();
  const source = createSceneContextSource(host);
  dispatchSceneContext(host, { instanceKey: 'scene-a', identity: { agentId: 'programming-helper', sessionId: 's1' } });
  dispatchSceneContext(host, { instanceKey: 'scene-b', identity: { agentId: 'programming-helper', sessionId: 's2' } });

  const received = [];
  source.subscribe(next => received.push(next));

  assert.deepEqual(received, [{ instanceKey: 'scene-b', identity: { agentId: 'programming-helper', sessionId: 's2' } }]);
});

test('别的面板实例与 window 上的现场上下文不串到本实例', () => {
  const host = new EventTarget();
  const anotherInstanceHost = new EventTarget();
  const windowStandIn = new EventTarget();
  const source = createSceneContextSource(host);
  const received = [];
  source.subscribe(next => received.push(next));

  dispatchSceneContext(anotherInstanceHost, { identity: { agentId: 'programming-helper', sessionId: 's2' } });
  dispatchSceneContext(windowStandIn, { identity: { agentId: 'programming-helper', sessionId: 's3' } });

  assert.deepEqual(received, []);
});

test('取消订阅后不再送达', () => {
  const host = new EventTarget();
  const source = createSceneContextSource(host);
  const received = [];
  const unsubscribe = source.subscribe(next => received.push(next));

  unsubscribe();
  dispatchSceneContext(host, { identity: { agentId: 'programming-helper', sessionId: 's1' } });

  assert.deepEqual(received, []);
});

test('异步订阅前的导航请求按序补投，listener 立即生效后不重复投递', () => {
  const host = new EventTarget();
  const source = createSceneContextSource(host);
  const send = detail => host.dispatchEvent(new CustomEvent('claw:files-navigate', { detail }));
  const first = { target: { path: 'one.ts' } };
  const second = { target: { path: 'two.ts' } };
  send(first);
  send(second);
  const received = [];
  source.subscribeNavigation(request => received.push(request));
  send({ target: { path: 'three.ts' } });
  assert.deepEqual(received, [first, second, { target: { path: 'three.ts' } }]);
});

test('监听只挂在容器上，卸载后容器上不留监听', () => {
  const host = new EventTarget();
  const source = createSceneContextSource(host);
  assert.equal(getEventListeners(host, EVENT).length, 1);

  source.dispose();

  assert.equal(getEventListeners(host, EVENT).length, 0);
});
