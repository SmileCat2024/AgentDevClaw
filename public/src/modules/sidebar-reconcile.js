/**
 * sidebar-reconcile.js — 左栏行级复用（按行身份对齐的新旧标记 reconcile）。
 *
 * 左栏重渲此前是整组 innerHTML 替换：渲染签名一变（轮询 tick、SSE 调用状态
 * 翻转、会话索引版本号推进……），整组节点连同没变化的行一起换成新节点。两个
 * 用户可见的后果都出自这里：
 *   - 鼠标停在某行上：新节点先失去 :hover，再经 .agent-item 的 background-color
 *     过渡淡回，表现为"高亮灭掉又亮"；
 *   - 按压期间到达的更新在松开时补做：被按住的行在 click 派发前被换掉，click
 *     不再产生（sidebar-layout 另把补渲染推迟到 click 之后，两处一起修）。
 *
 * 本模块按行身份对齐新旧标记：身份相同且标记一致的行保留原节点（悬停、焦点、
 * 进行中的过渡与动画都留在节点上）；内容变化的行就地更新（同步属性 + 递归处理
 * 子节点）；顺序变化时移动而非重建；多余的行移除，新行插入。
 *
 * 行与行容器（侧栏标记词汇，模板见 sidebar-render.js）：
 *   - 行：`.agent-item`，或直接包含一个 `.agent-item` 的 `.agent-entry`；身份取
 *     `.agent-item` 的 data-agent-id（工作空间 = APP id，会话 = runtimeId）。项目组
 *     `.agent-runtime-project-group` 以 project key 为身份。
 *   - 行容器：`.agent-group-items` / `.sidebar-root-app`（APP 行）、
 *     `.agent-runtime-list` / `.agent-runtime-project-items`（会话行）。
 *
 * 两条约束（改模板时同步）：
 *   - `style` 属性是运行期交互态（onSidebarItemPointerMove 写入的悬停渐显 CSS
 *     变量），行标记里不得出现 style 属性；就地更新不同步 style。类名变化时
 *     syncAttributes 借 style 临时关断过渡并恢复，不触碰其余内联属性。
 *   - 渲染后加在行上的属性/类（如 sidebar-layout 的整理把手装饰）必须经
 *     `prepare` 同样加到新行上，否则会被当作差异清除——这与整表重建的语义
 *     一致，但等于没有保留该行。
 */

const ROW_CONTAINER_SELECTOR = '.agent-group-items, .sidebar-root-app, .agent-runtime-list, .agent-runtime-project-items';

/** 行身份；不是行的节点返回 null（按无身份节点处理：每次整节点替换）。 */
function rowKey(node) {
  if (!(node instanceof Element)) return null;
  if (node.classList.contains('agent-runtime-project-group')) {
    return `project:${node.dataset.projectOwner || ''}:${node.dataset.projectKey || ''}`;
  }
  const item = node.classList.contains('agent-item') ? node : node.firstElementChild;
  return item?.classList.contains('agent-item') ? `agent:${item.dataset.agentId || ''}` : null;
}

const isBlankText = node => node.nodeType === Node.TEXT_NODE && node.data.trim() === '';

/**
 * 让 current 的属性与 next 一致，只写有差异的属性（避免无谓的样式失效与变更记录）。
 *
 * 类名有变化时，这一次同步临时关掉该元素的过渡。样式表里的过渡（.agent-item 的
 * background-color 0.2s）是给悬停这类交互用的；节点保留后，数据驱动的类名切换
 * （选中、调用中……）也会命中它，选中高亮会从"瞬间出现"变成"淡入"。整表重建时
 * 新节点带着最终类名插入、不过渡，这里保持同样的表现。
 */
function syncAttributes(current, next) {
  const classChanges = current.getAttribute('class') !== next.getAttribute('class');
  const inlineTransition = classChanges ? current.style.getPropertyValue('transition') : '';
  if (classChanges) current.style.setProperty('transition', 'none');
  for (const { name, value } of next.attributes) {
    if (name === 'style') continue;
    if (current.getAttribute(name) !== value) current.setAttribute(name, value);
  }
  for (const { name } of [...current.attributes]) {
    if (name !== 'style' && !next.hasAttribute(name)) current.removeAttribute(name);
  }
  if (!classChanges) return;
  // 先按"无过渡"算一次最终样式再恢复：两步之间不做样式计算会合并成一次样式变化，
  // 照样补出过渡。
  void getComputedStyle(current).backgroundColor;
  if (inlineTransition) current.style.setProperty('transition', inlineTransition);
  else {
    current.style.removeProperty('transition');
    // 行标记不带 style 属性：同步后不留空的 style=""，后续重渲才能走节点相等的快速路径。
    if (current.style.length === 0 && !next.hasAttribute('style')) current.removeAttribute('style');
  }
}

/**
 * 让 current 与 next 一致，返回此后代表该位置的节点（原节点，或替换上去的 next）。
 * next 来自解析后的模板片段，只在整节点替换时才被插入文档。
 */
function reconcileNode(current, next) {
  if (current.isEqualNode(next)) return current;
  if (current.nodeType === Node.TEXT_NODE && next.nodeType === Node.TEXT_NODE) {
    current.data = next.data;
    return current;
  }
  if (!(current instanceof Element) || !(next instanceof Element) || current.localName !== next.localName) {
    current.replaceWith(next);
    return next;
  }
  syncAttributes(current, next);
  if (next.matches(ROW_CONTAINER_SELECTOR)) reconcileRows(current, [...next.children]);
  else reconcileChildren(current, next);
  return current;
}

/** 非行容器：子节点按位置配对（模板结构固定，条件片段只出现在末尾或成段替换）。 */
function reconcileChildren(parent, nextParent) {
  const currentChildren = [...parent.childNodes];
  const nextChildren = [...nextParent.childNodes];
  const count = Math.max(currentChildren.length, nextChildren.length);
  for (let index = 0; index < count; index += 1) {
    const current = currentChildren[index];
    const next = nextChildren[index];
    if (!next) current.remove();
    else if (!current) parent.appendChild(next);
    else reconcileNode(current, next);
  }
}

/** 行容器：按行身份对齐，就地更新、移除多余行，最后只在顺序不符时移动节点。 */
function reconcileRows(container, nextRows) {
  for (const node of [...container.childNodes]) {
    if (isBlankText(node)) node.remove();
  }
  const currentRows = [...container.children];
  const byKey = new Map();
  for (const row of currentRows) {
    const key = rowKey(row);
    if (key !== null) {
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push(row);
    }
  }
  const used = new Set();
  const aligned = nextRows.map((next) => {
    const key = rowKey(next);
    const current = key === null ? undefined : byKey.get(key)?.shift();
    if (!current) return next;
    used.add(current);
    return reconcileNode(current, next);
  });
  for (const row of currentRows) {
    if (!used.has(row)) row.remove();
  }
  for (let index = 0; index < aligned.length; index += 1) {
    if (container.children[index] !== aligned[index]) {
      container.insertBefore(aligned[index], container.children[index] ?? null);
    }
  }
}

/**
 * 把 html（renderAgentItems 的输出）落到行容器 container：身份与标记都没变的行
 * 保留原节点，其余就地更新。`prepare(row)` 在新行参与比对前作用于每个顶层行，
 * 用来补上渲染后才加到行上的属性（见文件头的两条约束）。
 */
export function reconcileSidebarRows(container, html, { prepare = null } = {}) {
  const template = document.createElement('template');
  // 文档实现不解析模板时退回整组替换，即行级复用引入前的行为。真实浏览器恒有
  // template.content，走下面的对齐路径；没有的是 node 测试沙箱里的 document
  // 替身（innerHTML 只是字符串汇，不产生节点）。
  if (!template?.content) {
    container.innerHTML = html;
    return;
  }
  template.innerHTML = html;
  const rows = [...template.content.childNodes].filter(node => !isBlankText(node));
  if (prepare) {
    for (const row of rows) {
      if (row instanceof Element) prepare(row);
    }
  }
  reconcileRows(container, rows);
}
