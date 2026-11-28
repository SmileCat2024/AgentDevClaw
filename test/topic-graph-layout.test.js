/**
 * 主题详情「对话关系图」的模型归一与层次布局（topic-graph-layout.js）。
 *
 * 布局的承诺：只引用别人的对话在最左列，被引用的对话在右边，箭头顺着
 * 阅读方向；互引时较新的对话在左，回指的那条边被标出来；同一列里较新的
 * 在上。预期值按这套规则手算（列横坐标 = 边距 + 列号 × (节点宽 + 列间距)），
 * 不取自被测函数的输出。
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  TOPIC_GRAPH_METRICS,
  buildTopicGraphModel,
  fitTopicGraphMetrics,
  layoutTopicGraph,
} from '../public/src/modules/topic-graph-layout.js';

const M = TOPIC_GRAPH_METRICS;
const COLUMN_X = (column) => M.padding + column * (M.nodeWidth + M.columnGap); // 16 / 308 / 600
const NODE_ROW_Y = (row) => M.padding + row * (M.nodeHeight + M.rowGap); // 16 / 88 / 160
const CENTER_Y = (y) => y + M.nodeHeight / 2; // 节点中线

/** 按给定新旧顺序造节点（第一个最新）；输入顺序故意与时间顺序无关。 */
function nodes(...ids) {
  const step = 10;
  return ids.map((id, index) => ({
    id,
    title: `对话 ${id}`,
    updatedAt: new Date(Date.UTC(2026, 10, 14, 12, 0) - index * step * 60000).toISOString(),
    generations: 1,
    inScope: true,
  }));
}

const link = (source, target, count = 1) => ({ source, target, count, lastSeenAt: '' });

function positioned(layout) {
  return new Map(layout.nodes.map((node) => [node.id, node]));
}

/** 路径语法：M 起点，后接一段或多段「C 三次曲线」或「L 直线」（都是绝对坐标）。 */
const PATH_GRAMMAR = /^M-?[\d.]+ -?[\d.]+(?: C-?[\d.]+ -?[\d.]+, -?[\d.]+ -?[\d.]+, -?[\d.]+ -?[\d.]+| L-?[\d.]+ -?[\d.]+)+$/;

/** 按 SVG 路径语义（M / C / L，绝对坐标）把一条路径采样成折线点。 */
function samplePath(d) {
  const tokens = d.match(/[MCL]|-?[\d.]+/g).map((token) => (/^[MCL]$/.test(token) ? token : Number(token)));
  const points = [];
  let at = 0;
  let current = null;
  while (at < tokens.length) {
    const command = tokens[at++];
    if (command === 'M') {
      current = { x: tokens[at++], y: tokens[at++] };
      points.push({ ...current });
    } else if (command === 'L') {
      const end = { x: tokens[at++], y: tokens[at++] };
      for (let step = 1; step <= 40; step++) {
        points.push({ x: current.x + (end.x - current.x) * step / 40, y: current.y + (end.y - current.y) * step / 40 });
      }
      current = end;
    } else if (command === 'C') {
      const p1 = { x: tokens[at++], y: tokens[at++] };
      const p2 = { x: tokens[at++], y: tokens[at++] };
      const end = { x: tokens[at++], y: tokens[at++] };
      for (let step = 1; step <= 80; step++) {
        const t = step / 80;
        const u = 1 - t;
        points.push({
          x: u * u * u * current.x + 3 * u * u * t * p1.x + 3 * u * t * t * p2.x + t * t * t * end.x,
          y: u * u * u * current.y + 3 * u * u * t * p1.y + 3 * u * t * t * p2.y + t * t * t * end.y,
        });
      }
      current = end;
    } else {
      throw new Error('unexpected path command: ' + command);
    }
  }
  return points;
}

/**
 * 找出「从不相干的节点底下穿过」的边：任一采样点落进不是它两端的节点框内
 * （内缩 1px，贴着边掠过不算）。返回描述清单，空数组表示每条边都清晰。
 */
function edgesHiddenBehindOtherNodes(layout, metrics = M) {
  const hidden = [];
  for (const edge of layout.edges) {
    for (const node of layout.nodes) {
      if (node.id === edge.source || node.id === edge.target) continue;
      const inside = samplePath(edge.path).some((point) => point.x > node.x + 1 && point.x < node.x + metrics.nodeWidth - 1
        && point.y > node.y + 1 && point.y < node.y + metrics.nodeHeight - 1);
      if (inside) hidden.push(`${edge.source}>${edge.target} behind ${node.id}`);
    }
  }
  return hidden;
}

describe('buildTopicGraphModel', () => {
  it('normalizes cluster relations into nodes and merges duplicate links between the same pair', () => {
    const model = buildTopicGraphModel({
      relations: {
        threads: [
          { threadId: 'wt-a', title: '甲', updatedAt: '2026-11-14T10:00:00.000Z', generations: 3, headSessionId: 's-a3', projectId: '', openDirectory: 'D:/a', inScope: true },
          { threadId: 'wt-a', title: '甲（重复行）', inScope: false },
          { threadId: 'wt-b', title: '乙', inScope: false },
          { threadId: '', title: '没有线程号的脏数据' },
        ],
        links: [
          link('wt-a', 'wt-b', 2),
          link('wt-a', 'wt-b', 3),
          link('wt-a', 'wt-a', 1), // 自引用不成边
          link('wt-a', 'wt-missing', 1), // 端点不在成员里不成边
          { source: 'wt-b', target: 'wt-a' }, // 缺 count 按 1 计
        ],
      },
    });
    assert.equal(model.ready, true);
    assert.deepEqual(model.nodes.map((node) => node.id), ['wt-a', 'wt-b']);
    assert.equal(model.nodes[0].title, '甲', 'the first row for a thread wins');
    assert.deepEqual(
      model.nodes.map((node) => [node.inScope, node.projectId, node.openDirectory, node.headSessionId]),
      [[true, '', 'D:/a', 's-a3'], [false, '', '', '']],
      'inScope falls back to true only when the server omits it; other fields normalize to empty strings',
    );
    assert.deepEqual(model.links, [
      { source: 'wt-a', target: 'wt-b', count: 5, lastSeenAt: '' },
      { source: 'wt-b', target: 'wt-a', count: 1, lastSeenAt: '' },
    ]);
  });

  it('reports not ready instead of an empty graph when the server sent no relations', () => {
    assert.deepEqual(buildTopicGraphModel({ threads: [] }), { ready: false, nodes: [], links: [] });
    assert.deepEqual(buildTopicGraphModel({ relations: { threads: [], links: [] } }), { ready: false, nodes: [], links: [] });
    assert.deepEqual(buildTopicGraphModel(null), { ready: false, nodes: [], links: [] });
  });
});

describe('layoutTopicGraph', () => {
  it('lays a reference chain left to right so arrows follow the reading direction', () => {
    const layout = layoutTopicGraph({ ready: true, nodes: nodes('wt-a', 'wt-b', 'wt-c'), links: [link('wt-a', 'wt-b'), link('wt-b', 'wt-c')] });
    assert.deepEqual(layout.nodes.map((node) => [node.id, node.column, node.x, node.y]), [
      ['wt-a', 0, COLUMN_X(0), NODE_ROW_Y(0)],
      ['wt-b', 1, COLUMN_X(1), NODE_ROW_Y(0)],
      ['wt-c', 2, COLUMN_X(2), NODE_ROW_Y(0)],
    ]);
    assert.equal(layout.width, 3 * M.nodeWidth + 2 * M.columnGap + 2 * M.padding);
    assert.equal(layout.height, M.nodeHeight + 2 * M.padding);
    const edge = layout.edges[0];
    assert.equal(edge.kind, 'forward');
    // 从引用方右缘出发，到被引用方左缘（留出箭头空隙），贴中线略下方。
    assert.equal(edge.from.x, COLUMN_X(0) + M.nodeWidth);
    assert.equal(edge.to.x, COLUMN_X(1) - M.arrowGap);
    assert.equal(edge.from.y, CENTER_Y(NODE_ROW_Y(0)) + 5);
    assert.equal(edge.to.y, edge.from.y);
    // 相邻两列的边只有一段曲线，整段落在两列之间的空隙里
    assert.equal(edge.path, 'M236 47 C271 47, 271 47, 306 47');
  });

  it('puts the newer conversation on the left of a mutual reference and marks the return edge as backward', () => {
    // 输入故意把较旧的放前面（nodes 的第一个参数最新）：列归属由引用关系和
    // 时间决定，不由输入顺序决定。
    const layout = layoutTopicGraph({
      ready: true,
      nodes: nodes('wt-new', 'wt-old').reverse(),
      links: [link('wt-new', 'wt-old'), link('wt-old', 'wt-new')],
    });
    const byId = positioned(layout);
    assert.deepEqual([byId.get('wt-new').column, byId.get('wt-old').column], [0, 1], 'newest referencing conversation sits in the first column');
    const outgoing = layout.edges.find((edge) => edge.source === 'wt-new');
    const returning = layout.edges.find((edge) => edge.source === 'wt-old');
    assert.equal(outgoing.kind, 'forward');
    assert.equal(returning.kind, 'backward');
    // 回指边从较旧一方的左缘出发，回到较新一方的右缘，贴中线的另一侧。
    assert.deepEqual([returning.from.x, returning.to.x], [COLUMN_X(1), COLUMN_X(0) + M.nodeWidth + M.arrowGap]);
    assert.equal(returning.from.y, CENTER_Y(NODE_ROW_Y(0)) - 5, 'the two edges of a mutual reference run on opposite sides of the midline');
  });

  it('breaks a longer cycle the same way: one edge is the return edge, the rest still layer by reference depth', () => {
    const layout = layoutTopicGraph({
      ready: true,
      nodes: nodes('wt-a', 'wt-b', 'wt-c'),
      links: [link('wt-a', 'wt-b'), link('wt-b', 'wt-c'), link('wt-c', 'wt-a')],
    });
    assert.deepEqual(positioned(layout).get('wt-c').column, 2, 'c is two references deep from a');
    assert.deepEqual(
      layout.edges.map((edge) => [edge.source, edge.target, edge.kind]),
      [['wt-a', 'wt-b', 'forward'], ['wt-b', 'wt-c', 'forward'], ['wt-c', 'wt-a', 'backward']],
    );
  });

  it('stacks conversations that reference the same one in time order and centres the referenced one', () => {
    const layout = layoutTopicGraph({
      ready: true,
      nodes: nodes('wt-a', 'wt-b', 'wt-c', 'wt-hub'),
      links: [link('wt-a', 'wt-hub'), link('wt-b', 'wt-hub'), link('wt-c', 'wt-hub')],
    });
    const byId = positioned(layout);
    assert.deepEqual(['wt-a', 'wt-b', 'wt-c'].map((id) => byId.get(id).y), [NODE_ROW_Y(0), NODE_ROW_Y(1), NODE_ROW_Y(2)], 'newest on top');
    const columnHeight = 3 * M.nodeHeight + 2 * M.rowGap;
    assert.equal(byId.get('wt-hub').x, COLUMN_X(1));
    assert.equal(byId.get('wt-hub').y, M.padding + (columnHeight - M.nodeHeight) / 2, 'single node is centred against the taller column');
    const bToHub = layout.edges.find((edge) => edge.source === 'wt-b');
    assert.deepEqual([bToHub.from.y, bToHub.to.y], [CENTER_Y(NODE_ROW_Y(1)) + 5, byId.get('wt-hub').y + M.nodeHeight / 2 + 5]);
  });

  it('swaps rows within a column to remove avoidable crossings', () => {
    // 时间顺序下 P→S 与 Q→R 交叉；右列没有时间依据可守（S、R 互不相干），
    // 重心法应把 S 挪到 R 上面，使两条边各走各的。
    const layout = layoutTopicGraph({
      ready: true,
      nodes: nodes('wt-p', 'wt-q', 'wt-r', 'wt-s'),
      links: [link('wt-p', 'wt-s'), link('wt-q', 'wt-r')],
    });
    const byId = positioned(layout);
    assert.equal(byId.get('wt-p').y, byId.get('wt-s').y, 'p and its target s share a row');
    assert.equal(byId.get('wt-q').y, byId.get('wt-r').y, 'q and its target r share a row');
    assert.notEqual(byId.get('wt-p').y, byId.get('wt-q').y);
  });

  it('draws an edge that skips a column between the outer nodes, and keeps the middle column in between', () => {
    const layout = layoutTopicGraph({
      ready: true,
      nodes: nodes('wt-a', 'wt-b', 'wt-c'),
      links: [link('wt-a', 'wt-b'), link('wt-b', 'wt-c'), link('wt-a', 'wt-c', 4)],
    });
    const byId = positioned(layout);
    assert.deepEqual([byId.get('wt-a').column, byId.get('wt-b').column, byId.get('wt-c').column], [0, 1, 2]);
    const skip = layout.edges.find((edge) => edge.source === 'wt-a' && edge.target === 'wt-c');
    assert.equal(skip.kind, 'forward');
    assert.deepEqual([skip.from.x, skip.to.x], [COLUMN_X(0) + M.nodeWidth, COLUMN_X(2) - M.arrowGap]);
    assert.equal(skip.count, 4, 'edge data is carried through for the hover title');
  });

  it('takes a column-skipping edge through a reserved row of the column it passes instead of under its node', () => {
    // 左列 b、a，中列 m，右列 z。b→z 跨过中列；z→b 是互引的回指边，同样跨过中列。
    const layout = layoutTopicGraph({
      ready: true,
      nodes: nodes('wt-b', 'wt-a', 'wt-m', 'wt-z'),
      links: [link('wt-a', 'wt-m'), link('wt-m', 'wt-z'), link('wt-b', 'wt-z'), link('wt-z', 'wt-b')],
    });
    const byId = positioned(layout);
    // 中列内容 = 两个空行（各 20）+ m（52）+ 两个行距（各 20）= 132，是最高的列：画布高 = 132 + 2 × 16
    assert.equal(layout.height, 164);
    assert.deepEqual(['wt-b', 'wt-a', 'wt-m', 'wt-z'].map((id) => [id, byId.get(id).x, byId.get(id).y]), [
      ['wt-b', COLUMN_X(0), 20], // 左列高 124，在 132 里居中：上留 4
      ['wt-a', COLUMN_X(0), 92],
      ['wt-m', COLUMN_X(1), 96], // 两个空行排在 m 上面：16 + 2 × (20 + 20)
      ['wt-z', COLUMN_X(2), 56], // 右列高 52，居中：上留 40
    ]);
    const skipping = layout.edges.find((edge) => edge.source === 'wt-b' && edge.target === 'wt-z');
    const returning = layout.edges.find((edge) => edge.source === 'wt-z' && edge.target === 'wt-b');
    assert.equal(skipping.kind, 'forward');
    assert.equal(returning.kind, 'backward');
    // b 右缘 → 空隙里升到第一个空行中线 26 → 沿空行水平穿过中列 → 空隙里降到 z 左缘
    assert.equal(skipping.path, 'M236 51 C272 51, 272 26, 308 26 L528 26 C563 26, 563 87, 598 87');
    // z 左缘 → 空隙里到第二个空行中线 66 → 水平穿过中列 → 空隙里回到 b 右缘
    assert.equal(returning.path, 'M600 77 C564 77, 564 66, 528 66 L308 66 C273 66, 273 41, 238 41');
    // 两条水平段都离下面的 m 至少一个行距
    for (const y of [26, 66]) assert.equal(y + M.rowGap <= byId.get('wt-m').y, true, 'the row at ' + y + ' clears the node below it');
  });

  it('puts the reserved row where a straight line would cross the column, so the edge does not detour', () => {
    // t、b 在左列，m 在中列，z 在右列；b→z 跨过中列。b 的中线（114）比 m 的（78）低，
    // 直线穿过中列的位置在 m 下方 → 空行排在 m 下面，连线不必先绕到 m 上方。
    const layout = layoutTopicGraph({
      ready: true,
      nodes: nodes('wt-t', 'wt-b', 'wt-m', 'wt-z'),
      links: [link('wt-t', 'wt-m'), link('wt-m', 'wt-z'), link('wt-b', 'wt-z')],
    });
    const byId = positioned(layout);
    // 左列最高（124）。中列内容 92（m 52 + 行距 20 + 空行 20），居中 → 上留 16；
    // 右列内容 52，居中 → 上留 16 + 36
    assert.deepEqual([byId.get('wt-m').y, byId.get('wt-z').y], [32, 52]);
    const skipping = layout.edges.find((edge) => edge.source === 'wt-b' && edge.target === 'wt-z');
    // 空行中线 = 32 + 52 + 20 + 10
    assert.equal(skipping.path, 'M236 119 C272 119, 272 114, 308 114 L528 114 C563 114, 563 83, 598 83');
  });

  it('keeps every edge clear of the nodes it does not connect, whatever it has to cross', () => {
    const fixtures = {
      'two skipping edges into the same conversation': {
        ready: true,
        nodes: nodes('wt-p', 'wt-q', 'wt-r', 'wt-hub', 'wt-z'),
        links: [link('wt-p', 'wt-hub'), link('wt-hub', 'wt-z'), link('wt-q', 'wt-z'), link('wt-r', 'wt-z')],
      },
      'a cycle closing two columns back': {
        ready: true,
        nodes: nodes('wt-b', 'wt-a', 'wt-m', 'wt-z'),
        links: [link('wt-a', 'wt-m'), link('wt-m', 'wt-z'), link('wt-b', 'wt-z'), link('wt-z', 'wt-b')],
      },
      'several cycles and mutual references': {
        ready: true,
        nodes: nodes('a', 'b', 'c', 'd', 'e', 'f', 'g'),
        links: [link('a', 'c'), link('b', 'c'), link('c', 'd'), link('d', 'a'), link('e', 'f'), link('f', 'e'), link('g', 'c')],
      },
    };
    for (const [name, model] of Object.entries(fixtures)) {
      // 默认度量，以及收到底的窄度量（空隙只有 32px）
      for (const metrics of [M, { ...M, nodeWidth: 160, columnGap: 32 }]) {
        assert.deepEqual(edgesHiddenBehindOtherNodes(layoutTopicGraph(model, metrics), metrics), [], name);
      }
    }
  });

  it('keeps every node inside the canvas and every edge attached to its two nodes', () => {
    const layout = layoutTopicGraph({
      ready: true,
      nodes: nodes('a', 'b', 'c', 'd', 'e', 'f', 'g'),
      links: [link('a', 'c'), link('b', 'c'), link('c', 'd'), link('d', 'a'), link('e', 'f'), link('f', 'e'), link('g', 'c')],
    });
    assert.equal(layout.nodes.length, 7);
    assert.equal(layout.edges.length, 7);
    for (const node of layout.nodes) {
      assert.ok(node.x >= 0 && node.x + M.nodeWidth <= layout.width, `${node.id} fits horizontally`);
      assert.ok(node.y >= 0 && node.y + M.nodeHeight <= layout.height, `${node.id} fits vertically`);
    }
    const byId = positioned(layout);
    for (const edge of layout.edges) {
      assert.ok(byId.has(edge.source) && byId.has(edge.target));
      assert.match(edge.path, PATH_GRAMMAR, `${edge.source}>${edge.target} has a well-formed path`);
      assert.ok(['forward', 'backward', 'same-column'].includes(edge.kind));
    }
    // 节点两两不重叠。
    for (let i = 0; i < layout.nodes.length; i++) {
      for (let j = i + 1; j < layout.nodes.length; j++) {
        const p = layout.nodes[i];
        const q = layout.nodes[j];
        const overlap = p.x < q.x + M.nodeWidth && q.x < p.x + M.nodeWidth && p.y < q.y + M.nodeHeight && q.y < p.y + M.nodeHeight;
        assert.equal(overlap, false, `${p.id} and ${q.id} do not overlap`);
      }
    }
  });

  it('is deterministic regardless of input order', () => {
    const source = { ready: true, nodes: nodes('a', 'b', 'c', 'd'), links: [link('a', 'c'), link('b', 'd'), link('c', 'd')] };
    const forward = layoutTopicGraph(source);
    const shuffled = layoutTopicGraph({
      ready: true,
      nodes: [...source.nodes].reverse().map((node) => ({ ...node })),
      links: [...source.links].reverse().map((edge) => ({ ...edge })),
    });
    const shape = (layout) => ({
      nodes: layout.nodes.map((node) => [node.id, node.x, node.y]),
      edges: layout.edges.map((edge) => [edge.source, edge.target, edge.path]).sort(),
    });
    assert.deepEqual(shape(shuffled), shape(forward));
  });

  it('handles degenerate input without throwing', () => {
    // 没有节点就没有列：画布恒为「内容包围盒 + 两侧边距」
    const empty = layoutTopicGraph({ ready: false, nodes: [], links: [] });
    assert.deepEqual(
      { width: empty.width, height: empty.height, nodes: empty.nodes, edges: empty.edges, columns: empty.columns },
      { width: 2 * M.padding, height: 2 * M.padding, nodes: [], edges: [], columns: 0 },
    );
    const isolated = layoutTopicGraph({ ready: true, nodes: nodes('a', 'b'), links: [] });
    assert.deepEqual(isolated.nodes.map((node) => [node.id, node.column]), [['a', 0], ['b', 0]], 'conversations without links share the first column');
  });

  it('reports the number of columns and the metrics it laid out with', () => {
    const model = { ready: true, nodes: nodes('a', 'b', 'c'), links: [link('a', 'c'), link('b', 'c')] };
    assert.equal(layoutTopicGraph(model).columns, 2, 'two references both point at c: two columns');
    assert.deepEqual(layoutTopicGraph(model).metrics, TOPIC_GRAPH_METRICS, 'without explicit metrics the defaults are used');
    const narrow = { ...TOPIC_GRAPH_METRICS, nodeWidth: 160, columnGap: 40 };
    assert.deepEqual(layoutTopicGraph(model, narrow).metrics, narrow);
  });
});

// 手算依据是 topic-graph-layout.js 里写明的规则，不是函数输出：
//   默认画布宽 = 列数 × 220 + (列数 − 1) × 72 + 2 × 16
//   默认放得下 → 不换度量；放不下时依次：
//   ① 节点宽 220 不变，列间距收窄，48 为止（富余的像素都给列间距）
//   ② 列间距按 48 算出缺口，均摊到每列（向上取整）从节点宽里扣，160 为止
//   ③ 节点宽 160，列间距再收，32 为止；仍放不下 → 不换度量（调用方横向滚动）
describe('fitTopicGraphMetrics', () => {
  const only = (nodeWidth, columnGap) => ({ ...TOPIC_GRAPH_METRICS, nodeWidth, columnGap });

  it('keeps the default metrics when the default canvas already fits', () => {
    assert.equal(fitTopicGraphMetrics(1, 252), null, 'one column: 220 + 32');
    assert.equal(fitTopicGraphMetrics(3, 836), null, 'three columns: 660 + 144 + 32');
    assert.equal(fitTopicGraphMetrics(4, 1128), null, 'four columns: 880 + 216 + 32');
  });

  it('narrows the column gap first, by no more than the missing width', () => {
    assert.deepEqual(fitTopicGraphMetrics(4, 1127), only(220, 71), 'one pixel short of the default: the gap gives up one pixel');
    assert.deepEqual(fitTopicGraphMetrics(4, 1056), only(220, 48), '880 + 3 × 48 + 32: the gap reaches its comfortable floor');
  });

  it('then narrows the nodes, spreading the missing width over the columns', () => {
    assert.deepEqual(fitTopicGraphMetrics(4, 1055), only(219, 49), 'one pixel short at the comfortable gap: every node gives up one pixel');
    // 按 48 的间距缺 71px → 每列收 18px；808 + 3 × 48 + 32 = 984
    assert.deepEqual(fitTopicGraphMetrics(4, 985), only(202, 48));
  });

  it('stops narrowing the nodes at their floor and takes the rest out of the column gap', () => {
    // 5 列可用 985：按 48 的间距每列要收 68px（低于下限）→ 节点取下限 160；800 + 4 × 38 + 32 = 984
    assert.deepEqual(fitTopicGraphMetrics(5, 985), only(160, 38));
    assert.deepEqual(fitTopicGraphMetrics(5, 960), only(160, 32), '800 + 4 × 32 + 32: both at their floors');
  });

  it('gives up when even the floors do not fit, leaving the choice to the caller', () => {
    assert.equal(fitTopicGraphMetrics(5, 959), null, 'five columns need at least 960');
    assert.equal(fitTopicGraphMetrics(6, 985), null, 'six columns need at least 1152');
  });

  it('answers null when the available width or the column count is unknown', () => {
    for (const width of [undefined, 0, -1, NaN, Infinity, '985']) {
      assert.equal(fitTopicGraphMetrics(4, width), null, 'available width ' + String(width));
    }
    for (const columns of [undefined, 0, -1, 2.5, NaN]) {
      assert.equal(fitTopicGraphMetrics(columns, 985), null, 'column count ' + String(columns));
    }
  });

  it('yields a canvas that fits the available width, with nodes that do not overlap', () => {
    const chain = (ids) => {
      const links = ids.slice(1).map((id, index) => link(ids[index], id));
      return { ready: true, nodes: nodes(...ids), links };
    };
    const five = chain(['a', 'b', 'c', 'd', 'e']);
    assert.equal(layoutTopicGraph(five).columns, 5, 'a chain of four references is five columns');
    const metrics = fitTopicGraphMetrics(5, 985);
    const layout = layoutTopicGraph(five, metrics);
    assert.deepEqual(layout.metrics, metrics, 'the layout reports the metrics it was given');
    assert.ok(layout.width <= 985, 'canvas width ' + layout.width + ' fits the 985px graph area');
    const overlaps = [];
    for (const p of layout.nodes) {
      for (const q of layout.nodes) {
        if (p === q) continue;
        const apart = p.x + metrics.nodeWidth <= q.x || q.x + metrics.nodeWidth <= p.x || p.y + metrics.nodeHeight <= q.y || q.y + metrics.nodeHeight <= p.y;
        if (!apart) overlaps.push([p.id, q.id]);
      }
    }
    assert.deepEqual(overlaps, [], 'narrower nodes still leave every pair of nodes apart');
    // 放不下时不替调用方硬塞：默认画布确实比图区宽，由图区横向滚动
    assert.equal(fitTopicGraphMetrics(6, 985), null);
    assert.ok(layoutTopicGraph(chain(['a', 'b', 'c', 'd', 'e', 'f'])).width > 985);
  });
});
