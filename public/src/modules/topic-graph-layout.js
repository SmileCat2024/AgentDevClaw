/**
 * topic-graph-layout.js — 主题簇「对话关系图」的模型归一与层次布局（纯计算）。
 *
 * 节点 = 对话线程，边 = 显式引用（source 线程里有会话引用过 target 线程，
 * 数据来自 GET /protoclaw/topic_groups 每个簇的 relations）。节点之间的
 * 关系只有这一种，图上不表达别的含义。
 *
 * 布局是从左到右的分层布局：只引用别人、没被别人引用的线程在第 0 列，
 * 被它引用的线程在右边一列，依此类推——箭头因此整体顺着阅读方向
 * （左边的对话引用了右边的对话）。同一列内按最近更新时间排（新的在上），
 * 再用重心法上下扫几遍减少连线交叉。
 *
 * 互引（A 引用 B，B 也引用 A）在图里是环：分层时把环里「回指」的那条边
 * 从依据里拿掉（标为 backward），绘制时仍然画出来。连续对话互相回看在
 * 真实数据里很常见，不能假设输入是无环图。
 *
 * 连线不穿过任何节点：相邻两列的边是一条 S 形曲线，整条落在两列之间的空隙
 * 里；跨过中间列的长边在每个中间列里占一个预留空行，连线在空隙里过渡高度、
 * 在空行里水平穿过。被节点盖住一截的线会被读成从那个节点发出或到达。
 *
 * 列很多时整图横排会超宽：布局保持横向展开（列的语义是引用链的纵深，换行
 * 会切断阅读方向），由渲染层先按可用宽度收窄列间距与节点宽
 * （fitTopicGraphMetrics），收到下限仍放不下时保持下限度量，图区横向滚动。
 *
 * 零依赖、不触 DOM：渲染在 ph-topic-detail.js，测试直接 import。
 */

export const TOPIC_GRAPH_METRICS = Object.freeze({
  nodeWidth: 220,
  nodeHeight: 52,
  columnGap: 72,
  rowGap: 20,
  padding: 16,
  // 箭头尖端与被引用节点左缘之间留出的空隙
  arrowGap: 2,
});

/**
 * 默认度量放不下时的收窄顺序与下限。列间距先收到「舒适下限」（连线仍有
 * 余地），再收节点宽（标题靠省略号，全文在节点提示与下方对话列表里），
 * 最后才把列间距收到硬下限。收到下限仍放不下（列很多、窗口很窄）时调用方
 * 保持下限度量（floorTopicGraphMetrics）并横向滚动，不再继续缩。
 */
const TOPIC_GRAPH_FIT = Object.freeze({
  comfortableColumnGap: 48,
  minNodeWidth: 160,
  minColumnGap: 32,
});

/** 收到底的度量：节点与列间距都在硬下限，行距、边距、箭头空隙沿用默认。 */
export function floorTopicGraphMetrics() {
  return { ...TOPIC_GRAPH_METRICS, nodeWidth: TOPIC_GRAPH_FIT.minNodeWidth, columnGap: TOPIC_GRAPH_FIT.minColumnGap };
}

/**
 * 长边（跨过中间列的边）在中间列里占的空行高度：连线在空行正中水平穿过。
 * 上下各留一个行距，不会压到相邻的节点。跨带连线在带间隙里占的走廊行同高。
 */
const TRACK_HEIGHT = 20;

/**
 * 为 columnCount 列的关系图挑一组放得进 availableWidth 的度量。
 *
 * 默认度量放得下时返回 null（调用方照常用默认，不必重画）。放不下时按
 * TOPIC_GRAPH_FIT 的顺序收窄；收到下限仍放不下（列数很多、窗口很窄）也
 * 返回 null——调用方保持下限度量（floorTopicGraphMetrics）并横向滚动。
 * 可用宽度未知（非有限正数）同样返回 null。
 *
 * 只决定节点宽与列间距，行距、边距、箭头空隙沿用默认。零依赖、不触 DOM，
 * 宽度由调用方量好传入。
 */
export function fitTopicGraphMetrics(columnCount, availableWidth) {
  if (!Number.isInteger(columnCount) || columnCount <= 0) return null;
  if (!Number.isFinite(availableWidth) || availableWidth <= 0) return null;
  const { nodeWidth, columnGap, padding } = TOPIC_GRAPH_METRICS;
  const { comfortableColumnGap, minNodeWidth, minColumnGap } = TOPIC_GRAPH_FIT;
  const gaps = columnCount - 1;
  const widthOf = (node, gap) => columnCount * node + gaps * gap + padding * 2;
  if (widthOf(nodeWidth, columnGap) <= availableWidth) return null;
  // 固定节点宽：至少 minGap 放得下才成立，富余的像素全给列间距
  const withNodeWidth = (node, minGap) => {
    if (widthOf(node, minGap) > availableWidth) return null;
    const gap = gaps ? Math.floor((availableWidth - padding * 2 - columnCount * node) / gaps) : minGap;
    return { ...TOPIC_GRAPH_METRICS, nodeWidth: node, columnGap: Math.max(minGap, gap) };
  };
  // 第二步只收缩缺的那部分：缺口按列数均摊（向上取整）从节点宽里扣，
  // 可用宽度每少 1px 节点最多窄 1px，不会在临界处突然跳窄。
  const shortage = widthOf(nodeWidth, comfortableColumnGap) - availableWidth;
  const shrunk = nodeWidth - Math.ceil(shortage / columnCount);
  return withNodeWidth(nodeWidth, comfortableColumnGap)
    || (shrunk >= minNodeWidth ? withNodeWidth(shrunk, comfortableColumnGap) : null)
    || withNodeWidth(minNodeWidth, minColumnGap);
}

const edgeKey = (source, target) => source + '>' + target;

function timestampOf(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const parsed = Date.parse(String(value || ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

const round1 = (value) => Math.round(value * 10) / 10;

/**
 * 把服务端一个主题簇的 relations 归一成图模型。
 * 服务端未返回 relations（旧版服务端）时 ready=false，调用方展示
 * 「关系数据未就绪」而不是画一张空图。
 */
export function buildTopicGraphModel(group) {
  const relations = group?.relations;
  if (!relations || !Array.isArray(relations.threads) || !Array.isArray(relations.links)) {
    return { ready: false, nodes: [], links: [] };
  }
  const nodes = [];
  const seen = new Set();
  for (const thread of relations.threads) {
    const id = String(thread?.threadId || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    nodes.push({
      id,
      title: String(thread.title || '').trim(),
      agentId: String(thread.agentId || '').trim(),
      updatedAt: String(thread.updatedAt || '').trim(),
      generations: Number(thread.generations) || 0,
      headSessionId: String(thread.headSessionId || '').trim(),
      projectId: String(thread.projectId || '').trim(),
      openDirectory: String(thread.openDirectory || '').trim(),
      inScope: thread.inScope !== false,
    });
  }
  // 服务端已按线程对聚合；这里按对再合并一次，重复行不会画成两条线。
  const links = new Map();
  for (const link of relations.links) {
    const source = String(link?.source || '').trim();
    const target = String(link?.target || '').trim();
    if (!seen.has(source) || !seen.has(target) || source === target) continue;
    const count = Math.max(1, Number(link.count) || 1);
    const existing = links.get(edgeKey(source, target));
    if (existing) existing.count += count;
    else {
      links.set(edgeKey(source, target), {
        source,
        target,
        count,
        lastSeenAt: String(link.lastSeenAt || '').trim(),
      });
    }
  }
  return { ready: nodes.length > 0, nodes, links: [...links.values()] };
}

/** 邻接表：out[id] / in[id] 都是去重后的线程号数组（顺序跟随 links 输入）。 */
function adjacency(nodeIds, links) {
  const out = new Map(nodeIds.map((id) => [id, []]));
  const into = new Map(nodeIds.map((id) => [id, []]));
  for (const link of links) {
    if (!out.has(link.source) || !out.has(link.target)) continue;
    if (!out.get(link.source).includes(link.target)) out.get(link.source).push(link.target);
    if (!into.get(link.target).includes(link.source)) into.get(link.target).push(link.source);
  }
  return { out, into };
}

/**
 * 找出分层时要排除的「回指」边。DFS 遇到指向仍在递归栈上的节点的边，
 * 就是环上回头的那条；去掉这些边后剩下的图是无环的。
 */
function findBackEdges(nodeIds, out) {
  const color = new Map(nodeIds.map((id) => [id, 0])); // 0 未访问 / 1 在栈上 / 2 已完成
  const back = new Set();
  const visit = (id) => {
    color.set(id, 1);
    for (const target of out.get(id)) {
      if (color.get(target) === 1) back.add(edgeKey(id, target));
      else if (color.get(target) === 0) visit(target);
    }
    color.set(id, 2);
  };
  for (const id of nodeIds) {
    if (color.get(id) === 0) visit(id);
  }
  return back;
}

/** 最长路径分层（拓扑序上递推）：layer(v) = max(layer(u) + 1)，u 取无环图里的前驱。 */
function assignLayers(nodeIds, links, back) {
  const dagOut = new Map(nodeIds.map((id) => [id, []]));
  const indegree = new Map(nodeIds.map((id) => [id, 0]));
  for (const link of links) {
    if (back.has(edgeKey(link.source, link.target))) continue;
    dagOut.get(link.source).push(link.target);
    indegree.set(link.target, indegree.get(link.target) + 1);
  }
  const layer = new Map(nodeIds.map((id) => [id, 0]));
  const queue = nodeIds.filter((id) => indegree.get(id) === 0);
  for (let head = 0; head < queue.length; head++) {
    const id = queue[head];
    for (const target of dagOut.get(id)) {
      if (layer.get(id) + 1 > layer.get(target)) layer.set(target, layer.get(id) + 1);
      indegree.set(target, indegree.get(target) - 1);
      if (indegree.get(target) === 0) queue.push(target);
    }
  }
  return { dagOut, layer };
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  if (n === 0) return null;
  return n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
};

/** 各列内的纵向顺序：初值按更新时间，再做几轮重心法（相邻列邻居位置的中位数）。 */
function orderColumns(nodeIds, { dagOut, layer }, timeRank) {
  // 没有节点就没有列：画布恒为「内容包围盒 + 两侧边距」。
  const depth = nodeIds.length ? Math.max(0, ...[...layer.values()]) : -1;
  const columns = Array.from({ length: depth + 1 }, () => []);
  for (const id of nodeIds) columns[layer.get(id)].push(id);
  columns.forEach((column) => column.sort((a, b) => timeRank.get(a) - timeRank.get(b) || a.localeCompare(b)));
  const position = new Map();
  const syncColumn = (column) => column.forEach((id, index) => position.set(id, index));
  columns.forEach(syncColumn);
  const predecessors = new Map(nodeIds.map((id) => [id, []]));
  for (const [id, targets] of dagOut) {
    for (const target of targets) predecessors.get(target).push(id);
  }
  const sweeps = [
    { columns: [...columns.keys()], neighbours: predecessors },
    { columns: [...columns.keys()].reverse(), neighbours: dagOut },
  ];
  for (let round = 0; round < 2; round++) {
    for (const sweep of sweeps) {
      for (const index of sweep.columns) {
        const column = columns[index];
        column.sort((a, b) => {
          const rankOf = (id) => {
            const value = median(sweep.neighbours.get(id).map((neighbour) => position.get(neighbour)));
            return value === null ? position.get(id) : value;
          };
          return rankOf(a) - rankOf(b);
        });
        syncColumn(column);
      }
    }
  }
  return columns;
}

/**
 * 计算一张关系图的几何：每个节点的左上角坐标与每条边的路径。
 *
 * 前向边（forward）从引用方的右缘出发到被引用方的左缘；回指边（backward）
 * 方向相反、贴中线另一侧走，互引的两条边因此不会叠成一条。跨列的边由若干
 * 段组成：M 起点，之后每一段是「C 四次曲线」或「L 水平直线」——曲线段在列
 * 间空隙里过渡高度，直线段沿中间列的空行水平穿过。
 */
export function layoutTopicGraph(model, metrics = TOPIC_GRAPH_METRICS) {
  const { nodeWidth: w, nodeHeight: h, columnGap, rowGap, padding, arrowGap } = metrics;
  const inputNodes = Array.isArray(model?.nodes) ? model.nodes : [];
  const links = Array.isArray(model?.links) ? model.links : [];
  // 输入按最近更新在前排定一个稳定次序：无关系的节点、时间相同的节点都有确定位置。
  const nodes = [...inputNodes].sort((a, b) => timestampOf(b.updatedAt) - timestampOf(a.updatedAt) || a.id.localeCompare(b.id));
  const nodeIds = nodes.map((node) => node.id);
  const { out } = adjacency(nodeIds, links);
  const back = findBackEdges(nodeIds, out);
  const layered = assignLayers(nodeIds, links, back);
  const timeRank = new Map(nodeIds.map((id, index) => [id, index]));
  const columns = orderColumns(nodeIds, layered, timeRank);

  const columnCount = columns.length;
  // 列的 x：从左到右一列一列排开——列是从引用方到被引用方的纵深，整图横向
  // 展开（放不下由渲染层先收窄度量，收到底仍放不下就横向滚动），不换行。
  const columnLeft = (index) => padding + index * (w + columnGap);

  // 每列的内容 = 真实节点 + 长边（两端隔着不止一列的边）在中间列里占的空行。
  const layerOf = layered.layer;
  const tracks = [];
  for (const link of links) {
    const fromLayer = layerOf.get(link.source);
    const toLayer = layerOf.get(link.target);
    if (fromLayer === toLayer) continue;
    const step = toLayer > fromLayer ? 1 : -1;
    for (let column = fromLayer + step; column !== toLayer; column += step) {
      tracks.push({ key: edgeKey(link.source, link.target), link, column });
    }
  }
  const trackCounts = columns.map((_, index) => tracks.filter((track) => track.column === index).length);
  const stackedHeight = (nodeCount, trackCount) => nodeCount * h + trackCount * TRACK_HEIGHT
    + Math.max(0, nodeCount + trackCount - 1) * rowGap;
  const contentHeights = columns.map((column, index) => stackedHeight(column.length, trackCounts[index]));
  // 画布高 = 最高的那一列（各列在自己的高度里垂直居中），宽 = 全部列横排
  const contentHeight = Math.max(0, ...contentHeights);
  const width = columnCount * w + Math.max(0, columnCount - 1) * columnGap + padding * 2;
  const height = contentHeight + padding * 2;

  // 一列之内自上而下排开。真实节点以「没有空行时的居中位置」定先后（保持
  // 重心法给出的次序）；空行以「两端节点连成直线、穿过这一列的位置」定先后，
  // 这样连线在各个空隙里分担的高度变化最接近直线。
  const columnCenterX = (index) => columnLeft(index) + w / 2;
  const desiredNodeCenterY = (index, rowIndex) => padding
    + (contentHeight - stackedHeight(columns[index].length, 0)) / 2
    + rowIndex * (h + rowGap) + h / 2;
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const placed = new Map();
  const positionedNodes = [];
  const trackY = new Map(); // 空行中线：key 为 edgeKey + '@' + 列号
  columns.forEach((column, columnIndex) => {
    const items = column.map((id, rowIndex) => ({
      kind: 'node', id, tie: 'node:' + id, y: desiredNodeCenterY(columnIndex, rowIndex),
    }));
    for (const track of tracks) {
      if (track.column !== columnIndex) continue;
      const sourceColumn = layerOf.get(track.link.source);
      const targetColumn = layerOf.get(track.link.target);
      const sourceY = desiredNodeCenterY(sourceColumn, columns[sourceColumn].indexOf(track.link.source));
      const targetY = desiredNodeCenterY(targetColumn, columns[targetColumn].indexOf(track.link.target));
      const ratio = (columnCenterX(columnIndex) - columnCenterX(sourceColumn)) / (columnCenterX(targetColumn) - columnCenterX(sourceColumn));
      items.push({ kind: 'track', key: track.key, tie: 'track:' + track.key, y: sourceY + (targetY - sourceY) * ratio });
    }
    items.sort((a, b) => a.y - b.y || (a.tie < b.tie ? -1 : a.tie > b.tie ? 1 : 0));
    let cursor = padding + (contentHeight - contentHeights[columnIndex]) / 2;
    for (const item of items) {
      if (item.kind === 'track') {
        trackY.set(item.key + '@' + columnIndex, round1(cursor + TRACK_HEIGHT / 2));
        cursor += TRACK_HEIGHT + rowGap;
        continue;
      }
      const node = {
        ...byId.get(item.id),
        x: columnLeft(columnIndex),
        y: round1(cursor),
        column: columnIndex,
        row: columns[columnIndex].indexOf(item.id),
      };
      node.cx = node.x + w / 2;
      node.cy = node.y + h / 2;
      placed.set(item.id, node);
      positionedNodes.push(node);
      cursor += h + rowGap;
    }
  });

  // 一段 S 形曲线：两端走向都是水平的，两个控制点同在起止点的正中间
  const curveTo = (point, target) => {
    const mid = (point.x + target.x) / 2;
    return ' C' + mid + ' ' + point.y + ', ' + mid + ' ' + target.y + ', ' + target.x + ' ' + target.y;
  };

  const edges = links.map((link) => {
    const source = placed.get(link.source);
    const target = placed.get(link.target);
    const kind = target.column > source.column ? 'forward'
      : (target.column < source.column ? 'backward' : 'same-column');
    if (kind === 'same-column') {
      // 同列的边只在数据不满足分层前提时出现；从两节点的右缘绕出去，不横穿节点。
      const from = { x: source.x + w, y: source.cy + 5 };
      const to = { x: target.x + w, y: target.cy - 5 };
      const c1x = source.x + w + columnGap / 2;
      const path = 'M' + from.x + ' ' + from.y
        + ' C' + c1x + ' ' + from.y + ', ' + c1x + ' ' + to.y + ', ' + to.x + ' ' + to.y;
      return { ...link, kind, from, to, path };
    }
    const forward = kind === 'forward';
    const direction = forward ? 1 : -1;
    // 出发点与落点：前向边从源右缘到目标左缘，回指边从源左缘到目标右缘
    const from = { x: source.x + (forward ? w : 0), y: source.cy + direction * 5 };
    const to = { x: target.x + (forward ? -arrowGap : w + arrowGap), y: target.cy + direction * 5 };
    // 沿连线前进的方向，依次穿过中间的列——空隙里用 S 形曲线过渡到空行中线，
    // 列内沿空行水平走
    const key = edgeKey(link.source, link.target);
    let path = 'M' + from.x + ' ' + from.y;
    let point = from;
    for (let column = source.column + direction; column !== target.column; column += direction) {
      const y = trackY.get(key + '@' + column);
      const entry = { x: forward ? columnLeft(column) : columnLeft(column) + w, y };
      const exit = { x: forward ? columnLeft(column) + w : columnLeft(column), y };
      path += curveTo(point, entry) + ' L' + exit.x + ' ' + exit.y;
      point = exit;
    }
    path += curveTo(point, to);
    return { ...link, kind, from, to, path };
  });

  return {
    width,
    height,
    nodes: positionedNodes,
    edges,
    columns: columns.length,
    metrics: { nodeWidth: w, nodeHeight: h, columnGap, rowGap, padding, arrowGap },
  };
}
