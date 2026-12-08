/**
 * 状态注入入口的错误契约（纯函数，不需要沙箱）。
 *
 * `test/p2-classic-hosts.js` 的 ESM_STATE_DOMAINS 表 + 三个解析 / 读写函数是撤桥后
 * 测试注入状态的唯一通道。它们的价值全在"拼错就报错"：名字错了若退化成 undefined，
 * 用例会继续跑在模块初值上，断言看起来仍然通过（试点前踩过这条静默失败）。
 *
 * 这里只钉契约的两条骨架——抛不抛、错误里带不带域名或键名——不锁定整句文案，
 * 文案随诊断需要演进时不必同步改测试。
 *
 * 为什么不用沙箱：这些函数只做查表与命名空间属性访问，传普通对象即可覆盖全部分支。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ESM_STATE_DOMAINS,
  resolveStateDomain,
  writeDomainState,
  readDomainState,
} from './p2-classic-hosts.js';

const KNOWN_DOMAIN = Object.keys(ESM_STATE_DOMAINS)[0];
const KNOWN_KEY = Object.keys(ESM_STATE_DOMAINS[KNOWN_DOMAIN].keys)[0];

test('resolveStateDomain：未知域抛错，错误里带域名', () => {
  assert.throws(
    () => resolveStateDomain('no-such-domain', KNOWN_KEY),
    (error) => error instanceof Error && error.message.includes('no-such-domain'),
  );
});

test('resolveStateDomain：已知域的未知键抛错，错误里带键名', () => {
  assert.throws(
    () => resolveStateDomain(KNOWN_DOMAIN, 'no-such-key'),
    (error) => error instanceof Error && error.message.includes('no-such-key'),
  );
});

test('resolveStateDomain：已登记的域与键返回模块路径和读写导出名', () => {
  const { module, slot } = resolveStateDomain(KNOWN_DOMAIN, KNOWN_KEY);
  assert.equal(typeof module, 'string');
  assert.equal(typeof slot.read, 'string');
  assert.equal(typeof slot.write, 'string');
});

test('writeDomainState：模块没有对应 setter 时抛错，错误里带域和键', () => {
  // 命名空间是普通对象，故意只给 read 导出、不给 write 导出。
  const namespace = { [ESM_STATE_DOMAINS[KNOWN_DOMAIN].keys[KNOWN_KEY].read]: undefined };
  assert.throws(
    () => writeDomainState(namespace, KNOWN_DOMAIN, KNOWN_KEY, 'value'),
    (error) => error instanceof Error
      && error.message.includes(KNOWN_DOMAIN)
      && error.message.includes(KNOWN_KEY),
  );
});

test('writeDomainState：setter 不是函数时同样抛错（导出被改成常量也算缺席）', () => {
  const writeName = ESM_STATE_DOMAINS[KNOWN_DOMAIN].keys[KNOWN_KEY].write;
  assert.throws(
    () => writeDomainState({ [writeName]: 42 }, KNOWN_DOMAIN, KNOWN_KEY, 'value'),
    (error) => error instanceof Error && error.message.includes(writeName),
  );
});

test('writeDomainState：setter 存在时把值写进去并回传', () => {
  const writeName = ESM_STATE_DOMAINS[KNOWN_DOMAIN].keys[KNOWN_KEY].write;
  const calls = [];
  const returned = writeDomainState(
    { [writeName]: (value) => calls.push(value) },
    KNOWN_DOMAIN,
    KNOWN_KEY,
    'written',
  );
  assert.deepEqual(calls, ['written']);
  assert.equal(returned, 'written');
});

test('readDomainState：模块没有对应导出时抛错，错误里带域和键', () => {
  assert.throws(
    () => readDomainState({}, KNOWN_DOMAIN, KNOWN_KEY),
    (error) => error instanceof Error
      && error.message.includes(KNOWN_DOMAIN)
      && error.message.includes(KNOWN_KEY),
  );
});

test('readDomainState：命名空间缺席（null / undefined）时抛错', () => {
  for (const namespace of [null, undefined]) {
    assert.throws(() => readDomainState(namespace, KNOWN_DOMAIN, KNOWN_KEY));
  }
});

test('readDomainState：导出存在但当前值是 undefined 时正常返回 undefined', () => {
  // 这一条是 `'x' in namespace` 判断的存在理由：`export let x` 在赋值前就是
  // undefined，若按值判断会把它误报成"导出丢了"。
  const readName = ESM_STATE_DOMAINS[KNOWN_DOMAIN].keys[KNOWN_KEY].read;
  assert.equal(readDomainState({ [readName]: undefined }, KNOWN_DOMAIN, KNOWN_KEY), undefined);
});

test('readDomainState：导出存在时返回当前值', () => {
  const readName = ESM_STATE_DOMAINS[KNOWN_DOMAIN].keys[KNOWN_KEY].read;
  const value = { marker: true };
  assert.equal(readDomainState({ [readName]: value }, KNOWN_DOMAIN, KNOWN_KEY), value);
});

test('readDomainState：getter 形态的读导出（readKind= getter）调用后取值', () => {
  // i18n-environment 的 owner 用 state 对象 + get/set 函数，没有可变绑定可读。
  const getterDomain = Object.keys(ESM_STATE_DOMAINS)
    .find((domain) => Object.values(ESM_STATE_DOMAINS[domain].keys).some((slot) => slot.readKind === 'getter'));
  if (!getterDomain) return; // 尚无 getter 形态的域时跳过（表形状随批次演进）
  const key = Object.keys(ESM_STATE_DOMAINS[getterDomain].keys)
    .find((name) => ESM_STATE_DOMAINS[getterDomain].keys[name].readKind === 'getter');
  const readName = ESM_STATE_DOMAINS[getterDomain].keys[key].read;
  let called = 0;
  const namespace = { [readName]: () => { called += 1; return 'from-getter'; } };
  assert.equal(readDomainState(namespace, getterDomain, key), 'from-getter');
  assert.equal(called, 1);
});

test('readDomainState：声明 getter 形态但导出不是函数时抛错', () => {
  const getterDomain = Object.keys(ESM_STATE_DOMAINS)
    .find((domain) => Object.values(ESM_STATE_DOMAINS[domain].keys).some((slot) => slot.readKind === 'getter'));
  if (!getterDomain) return;
  const key = Object.keys(ESM_STATE_DOMAINS[getterDomain].keys)
    .find((name) => ESM_STATE_DOMAINS[getterDomain].keys[name].readKind === 'getter');
  const readName = ESM_STATE_DOMAINS[getterDomain].keys[key].read;
  assert.throws(
    () => readDomainState({ [readName]: 'not-a-function' }, getterDomain, key),
    (error) => error instanceof Error && error.message.includes(readName),
  );
});
