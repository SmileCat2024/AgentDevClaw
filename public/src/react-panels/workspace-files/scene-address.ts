// 文件面板的内容地址（ADR-0060 决策 5 / ADR-0057 请求形状）：
// { type: 'files-scene', target: { panes }, params: { selected, activePane, splitRatio, splitDirection } }
//
// - panes 按顺序列出含文件页签的栏，每栏给出页签 id 列表（含 'tree' 常驻页签
//   如在）；只有文件树的栏不进地址（文件树专属形态不报告，报告 null 清除）。
// - selected 与 panes 对齐，是各栏激活页签；activePane 是激活栏在 panes 里的
//   下标（激活栏不含文件页签时取 0）；splitRatio / splitDirection 原样带上。
// - 地址不含 identity / 文件内容：归属由实例键承担，文件内容恢复时按路径重读。
// 构造与解析都是纯函数、可独立单测；解析按「能恢复多少恢复多少」的宽松口径，
// 形状完全不可用时返回 null（调用方回退默认单栏形态）。

export type AddressPane = { id: number; tabs: string[]; active: string };

export type FilesSceneAddress = {
  type: 'files-scene';
  target: { panes: string[][] };
  params: { selected: string[]; activePane: number; splitRatio: number; splitDirection: 'horizontal' | 'vertical' };
};

export type RestoredScene = {
  panes: AddressPane[];
  activePaneId: number;
  splitRatio: number;
  splitDirection: 'horizontal' | 'vertical';
  filePaths: string[];
};

const TREE_TAB = 'tree';
const clampRatio = (value: number) => Math.min(0.8, Math.max(0.2, value));

/** 构造当前现场的内容地址；无文件页签时返回 null（无可恢复现场）。 */
export function buildSceneAddress(
  panes: AddressPane[],
  activePaneId: number,
  splitRatio: number,
  splitDirection: 'horizontal' | 'vertical',
): FilesSceneAddress | null {
  const withFiles = panes.filter(pane => Array.isArray(pane.tabs) && pane.tabs.some(id => id !== TREE_TAB));
  if (withFiles.length === 0) return null;
  const activeIndex = Math.max(0, withFiles.findIndex(pane => pane.id === activePaneId));
  return {
    type: 'files-scene',
    target: { panes: withFiles.map(pane => [...pane.tabs]) },
    params: {
      selected: withFiles.map(pane => pane.active),
      activePane: activeIndex,
      splitRatio: clampRatio(splitRatio),
      splitDirection: splitDirection === 'vertical' ? 'vertical' : 'horizontal',
    },
  };
}

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(item => typeof item === 'string');

/**
 * 解析地址为可恢复的现场结构（页签 id 从 1 起重排；文件页签收进 filePaths
 * 由调用方按路径重读）。地址缺失、类型不符或一个文件页签都没有时返回 null。
 */
export function parseSceneAddress(raw: unknown): RestoredScene | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const address = raw as Partial<FilesSceneAddress>;
  if (address.type !== 'files-scene' || !address.target || typeof address.target !== 'object') return null;
  const rawPanes = address.target.panes;
  if (!Array.isArray(rawPanes)) return null;
  const tabLists = rawPanes.map(pane => (isStringArray(pane) ? pane.filter(id => id !== '') : []))
    .filter(tabs => tabs.length > 0);
  if (tabLists.length === 0) return null;
  if (!tabLists.some(tabs => tabs.some(id => id !== TREE_TAB))) return null; // 纯文件树现场（构造侧不产生，解析侧对称拒绝）
  const params = (address.params && typeof address.params === 'object' ? address.params : {}) as Partial<FilesSceneAddress['params']>;
  const selected = isStringArray(params.selected) ? params.selected : [];
  const panes: AddressPane[] = tabLists.map((tabs, index) => ({
    id: index + 1,
    tabs,
    active: tabs.includes(selected[index]) ? selected[index] as string : tabs[0] as string,
  }));
  const rawActive = typeof params.activePane === 'number' && Number.isInteger(params.activePane)
    && params.activePane >= 0 && params.activePane < panes.length
    ? params.activePane : 0;
  const filePaths = [...new Set(panes.flatMap(pane => pane.tabs).filter(id => id !== TREE_TAB))];
  return {
    panes,
    activePaneId: panes[rawActive].id,
    splitRatio: typeof params.splitRatio === 'number' && Number.isFinite(params.splitRatio)
      ? clampRatio(params.splitRatio) : 0.5,
    splitDirection: params.splitDirection === 'vertical' ? 'vertical' : 'horizontal',
    filePaths,
  };
}
