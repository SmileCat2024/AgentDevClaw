/**
 * Handoff 接续包解析 — runtime 侧消费端唯一入口。
 *
 * 接续包是框架的 ContinuityPackage（schemaVersion 2，ADR-0074 D7）：单一
 * schema，只装 content / states / identity 与宿主 bookkeeping。消费端读取
 * 规范结构，不存在字段名回退链，纯文本兜底已退役。
 *
 * 存量 v1 handoff JSON 只在 `normalizeHandoffPackage` 的版本分支经框架
 * `parseLegacyContinuityPackage` 这一个显式入口兼容读取。
 */

import {
  LEGACY_CONTINUITY_SCHEMA_VERSION,
  parseContinuityPackage,
  parseLegacyContinuityPackage,
} from '@agentdevjs/core';

/**
 * 把已解析的 handoff JSON 归一化为规范接续包。
 *
 * schemaVersion=1 走单一终止兼容入口；升级前写出的分支注入文件没有
 * schemaVersion、只带 v1 独有的 featureContinuity 容器，按形态识别后同样
 * 走该入口。其余交框架严格校验（版本不符 / 未知字段 / 缺字段直接抛错）。
 */
export function normalizeHandoffPackage(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('continuity package must be a JSON object');
  }
  if (value.schemaVersion === LEGACY_CONTINUITY_SCHEMA_VERSION) {
    return parseLegacyContinuityPackage(value);
  }
  if (value.schemaVersion === undefined && value.featureContinuity !== undefined) {
    return parseLegacyContinuityPackage({ ...value, schemaVersion: LEGACY_CONTINUITY_SCHEMA_VERSION });
  }
  return parseContinuityPackage(value);
}

/**
 * 读取接续包的宿主簿记段（规范包里可选的对象段；缺失按空对象处理）。
 * 消费端只应从这里取 bookkeeping，不在各处重复防御性取值。
 */
export function readHandoffBookkeeping(pkg) {
  const bookkeeping = pkg?.bookkeeping;
  return bookkeeping && typeof bookkeeping === 'object' && !Array.isArray(bookkeeping) ? bookkeeping : {};
}

/**
 * 读取 JSON 文本形态的 handoff 接续包。
 *
 * @param {string} raw - handoff 包 JSON 文本
 * @param {string} sourceLabel - 错误信息定位标签（env 名或文件路径）
 * @returns {import('@agentdevjs/core').ContinuityPackage | null}
 */
export function parseHandoffContent(raw, sourceLabel) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return null;
  try {
    return normalizeHandoffPackage(JSON.parse(text));
  } catch (error) {
    throw new Error(`解析 handoff 内容失败 (${sourceLabel}): ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * 接续包 seed 装配参数（runtime 侧唯一构造点）。
 *
 * 框架 HandoffSeedFeature 经此接收规范接续包；appendix 已随包 content 携带，
 * 由框架构造步骤在种子之后注入。
 */
export function buildHandoffSeedConfig(pkg) {
  return { package: pkg };
}
