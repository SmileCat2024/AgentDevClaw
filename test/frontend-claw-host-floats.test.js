/**
 * ClawHost 浮动插件组件（host.floats）行为钉子。
 *
 * 钉什么：插件把面板里的一个节点交给宿主后，节点由页面级浮层持有——按住
 * 拖动移动、位置被记住，放回时同一个节点回到面板原位；面板已关时放回=
 * 丢弃节点并请求打开面板。插件卸载按 owner 收回。
 *
 * 装载路线：classic 沙箱 + dom-harness 的真实节点树。dom-harness 缺的
 * DOM 面（节点连通性、后向兄弟、Shadow DOM、按样式定位的几何信息、文档层
 * 监听、指针捕获）在 patchTree / captureAwarePointer 里补齐；指针事件经节点树
 * 的 dispatch 派发到外壳。夹具的几何信息是简化的：拉出瞬间的位置按节点原矩形
 * 断言，外壳自身边框造成的偏移、真实的指针捕获与跨 Shadow 边界的事件由
 * 端到端实测覆盖。
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createFrontendSandbox } from './helpers/frontend-vm.js';
import { createDomHarness } from './helpers/dom-harness.js';
import { withP2EsmCase } from './helpers/p2-esm-case.js';

const STATE_KEY = 'claw-plugin-floating:v2';
// 夹具里浮层内容的尺寸；拖动与边界断言按它计算。
const FLOAT_SIZE = { width: 200, height: 160 };
// 动作钮悬在外壳右上角外侧 14px（layout.css .claw-float__actions）：
// 贴近视口上缘时必须给它留出位置，按钮才不会被裁掉。
const ACTION_OVERHANG = 14;

function patchTree(document) {
  const proto = Object.getPrototypeOf(document.body);
  // 按下后宿主把指针事件的监听挂在文档层。夹具的 document 既不能监听、也不在事件的
  // 冒泡链上（body 没有父节点）：这里让 body 与 head 挂到文档根元素下，并把 document
  // 的监听转给它，事件才能从浮层一路冒泡到文档层。
  const root = document.documentElement;
  document.body.parentNode = root;
  document.head.parentNode = root;
  document.addEventListener = root.addEventListener.bind(root);
  document.removeEventListener = root.removeEventListener.bind(root);
  Object.defineProperty(proto, 'isConnected', {
    configurable: true,
    get() {
      let node = this;
      while (node?.parentNode) node = node.parentNode;
      return node === root || node === document.body || node === document.head;
    },
  });
  Object.defineProperty(proto, 'nextSibling', {
    configurable: true,
    get() {
      if (!this.parentNode) return null;
      const siblings = this.parentNode.children;
      return siblings[siblings.indexOf(this) + 1] || null;
    },
  });
  proto.attachShadow = function attachShadow() {
    const root = new proto.constructor('#shadow-root');
    root.host = this;
    // 指针事件会从 Shadow 树里继续冒泡到宿主元素（真实浏览器的 composed 事件）：
    // 把根节点指回宿主，在浮层内容上派发的事件才能到达外壳。
    root.parentNode = this;
    this.shadowRoot = root;
    return root;
  };
  // 几何信息：节点可用 __rect 指定矩形；已定位的节点按 left/top 给出；
  // 其余节点在原点且不占尺寸。
  proto.getBoundingClientRect = function getBoundingClientRect() {
    if (this.__rect) return this.__rect;
    const left = Number.parseFloat(this.style.left);
    const top = Number.parseFloat(this.style.top);
    if (Number.isFinite(left) && Number.isFinite(top)) return { left, top, ...FLOAT_SIZE };
    return { left: 0, top: 0, width: 0, height: 0 };
  };
}

function createFloatHost(storage, { language } = {}) {
  const document = createDomHarness().document;
  patchTree(document);
  const ctx = createFrontendSandbox({ document });
  if (storage) {
    ctx.localStorage = storage;
    ctx.window.localStorage = storage;
  }
  if (language) ctx.currentLanguage = language;
  ctx.loadSource('public/src/modules/claw-host.js');
  return {
    document,
    host: ctx.window.ClawHost,
    storage: ctx.window.localStorage,
    window: ctx.window,
    viewport: { width: ctx.window.innerWidth, height: ctx.window.innerHeight },
  };
}

/** 面板里被拉出的节点，前后各有一个邻居，用来验证放回原位。 */
function createPanelContent(document) {
  const panel = document.createElement('div');
  const before = document.createElement('p');
  const node = document.createElement('section');
  const after = document.createElement('p');
  panel.appendChild(before);
  panel.appendChild(node);
  panel.appendChild(after);
  document.body.appendChild(panel);
  return { panel, before, node, after };
}

function floatOf(document) {
  const shell = document.querySelector('.claw-float');
  const bodyHost = shell?.children.find((child) => child.className === 'claw-float__body');
  return { shell, bodyHost };
}

function positionOf(shell) {
  return { left: Number.parseFloat(shell.style.left), top: Number.parseFloat(shell.style.top) };
}

/** 节点在面板里位于屏幕 (300, 120)，从这里拉出来，浮层就有了确定的起点。 */
function tearOffAt(host, node) {
  node.__rect = { left: 300, top: 120, ...FLOAT_SIZE };
  assert.equal(host.floats.tearOff('pet', node), true);
}

function pointer(shell, type, fields) {
  return shell.dispatch(type, { button: 0, composedPath: () => [shell], ...fields });
}

/**
 * 模拟指针捕获（真实浏览器：元素捕获某个指针后，这个指针的后续事件只派发给它，
 * 不再到达它内部的内容）。返回一个按指针派发事件的函数。
 */
function captureAwarePointer(shell) {
  const held = new Set();
  shell.setPointerCapture = (pointerId) => held.add(pointerId);
  return (target, type, fields) => {
    const receiver = held.has(fields.pointerId) ? shell : target;
    return receiver.dispatch(type, { button: 0, composedPath: () => [shell], ...fields });
  };
}

/** 让放回落点位于视口右侧 260px 宽的区域。 */
function placeReturnZone(document, viewport) {
  const zone = document.querySelector('.claw-float-return-zone');
  zone.__rect = { left: viewport.width - 260, top: 0, width: 260, height: viewport.height };
  return zone;
}

/** 页面上正显示着的放回落点；没有就返回 null。 */
function visibleReturnZone(document) {
  return document.querySelectorAll('.claw-float-return-zone').find((zone) => zone.classList.contains('is-visible')) || null;
}

/** 文档层此刻挂着的指针事件监听：每次按压结束后应当一个不剩。 */
function documentPointerListeners(document) {
  const listeners = document.documentElement.listeners;
  return ['pointermove', 'pointerup', 'pointercancel'].flatMap((type) => listeners.get(type) || []).length;
}

async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
}

describe('ClawHost floats：拉出与放回', () => {
  it('拉出后节点由页面级浮层持有、面板原位留下占位；放回时同一个节点回到原处', () => {
    const { document, host } = createFloatHost();
    const { panel, before, node, after } = createPanelContent(document);
    const settled = [];
    host.floats.register('pet', { label: '宠物', onSettle: (settledNode) => settled.push(settledNode) });

    assert.equal(host.floats.tearOff('pet', node), true);
    assert.equal(host.floats.isOpen('pet'), true);
    const { shell, bodyHost } = floatOf(document);
    assert.ok(shell, '页面上出现浮动外壳');
    assert.equal(shell.parentNode, document.body, '浮层挂在页面层，不属于任何面板');
    assert.equal(node.parentNode, bodyHost.shadowRoot, '节点由浮层的内容区持有');
    const [placeholder] = panel.querySelectorAll('.claw-float-placeholder');
    assert.ok(placeholder, '节点原来的位置留下占位');
    assert.deepEqual(panel.children, [before, placeholder, after], '面板里只剩占位，且就在节点原来的位置');
    assert.equal(shell.classList.contains('is-dragging'), false, '没有按住指针时只浮出，不进入拖动');

    assert.equal(host.floats.returnToPanel('pet'), true);
    assert.equal(host.floats.isOpen('pet'), false);
    assert.equal(document.querySelector('.claw-float'), null, '浮动外壳从页面移除');
    assert.deepEqual(panel.children, [before, node, after], '同一个节点回到原来的邻居之间');
    assert.equal(panel.querySelector('.claw-float-placeholder'), null, '占位随放回移除');
    assert.deepEqual(settled, [node], '插件被告知节点已回到原位');
  });

  it('从面板里拉出时浮层落在节点的屏幕位置上，并接着跟随仍按住的那次拖动', () => {
    const { document, host, viewport } = createFloatHost();
    const { node } = createPanelContent(document);
    host.floats.register('pet', { label: '宠物' });

    const pressed = { pointerId: 5, clientX: 340, clientY: 170, buttons: 1 };
    node.__rect = { left: 300, top: 120, ...FLOAT_SIZE };
    assert.equal(host.floats.tearOff('pet', node, pressed), true);
    const { shell } = floatOf(document);
    assert.deepEqual(positionOf(shell), { left: 300, top: 120 }, '拉出瞬间浮层落在节点原来的屏幕位置');
    assert.equal(shell.classList.contains('is-dragging'), true, '接着刚才按住的那次拖动');
    placeReturnZone(document, viewport);

    pointer(shell, 'pointermove', { pointerId: 5, clientX: 440, clientY: 250 });
    assert.deepEqual(positionOf(shell), { left: 400, top: 200 }, '指针移动多少，浮层跟着移动多少');
    pointer(shell, 'pointerup', { pointerId: 5, clientX: 440, clientY: 250 });
    assert.equal(shell.classList.contains('is-dragging'), false);
    assert.equal(host.floats.isOpen('pet'), true, '没放在落点上：继续浮着');
  });

  it('节点进入浮层后缩小了：抓取点按比例留在节点上的同一位置', () => {
    const { document, host } = createFloatHost();
    const { node } = createPanelContent(document);
    // 面板里 400×320 的节点，浮出时切到紧凑外观，缩成 200×160。
    node.__rect = { left: 300, top: 120, width: 400, height: 320 };
    host.floats.register('pet', {
      label: '宠物',
      onFloat: (floatingNode) => { floatingNode.__rect = { left: 300, top: 120, ...FLOAT_SIZE }; },
    });

    // 按在节点左上往右下各四分之一处 (400, 200) 往外拖。
    host.floats.tearOff('pet', node, { pointerId: 5, clientX: 400, clientY: 200, buttons: 1 });
    const { shell } = floatOf(document);
    // 缩小后节点上的同一相对位置是左上往右下各 (50, 40)：它要落在指针 (400, 200) 下。
    assert.deepEqual(positionOf(shell), { left: 350, top: 160 }, '抓取点还在指针下');

    pointer(shell, 'pointermove', { pointerId: 5, clientX: 500, clientY: 280 });
    assert.deepEqual(positionOf(shell), { left: 450, top: 240 }, '指针移动多少，浮层跟着移动多少');
  });

  it('面板已关闭时放回：节点被移出页面、插件被告知丢弃它，并请求打开面板', () => {
    const { document, host } = createFloatHost();
    const { panel, node } = createPanelContent(document);
    const railButton = document.createElement('button');
    const clicks = [];
    railButton.className = 'rail-button';
    railButton.dataset.panel = 'pet';
    railButton.click = () => clicks.push('open');
    document.body.appendChild(railButton);
    const dropped = [];
    host.floats.register('pet', { label: '宠物', onDetach: (droppedNode) => dropped.push(droppedNode) });

    host.floats.tearOff('pet', node);
    panel.remove();
    assert.equal(host.floats.returnToPanel('pet'), true);
    assert.equal(host.floats.isOpen('pet'), false);
    assert.equal(node.parentNode, null, '原位已不在页面上：节点被移除');
    assert.deepEqual(dropped, [node]);
    assert.deepEqual(clicks, ['open']);
  });

  it('浮动组件的 id 与面板 id 不同时，放回打开的是登记时指定的那个面板', () => {
    const { document, host } = createFloatHost();
    const { panel, node } = createPanelContent(document);
    // 一个面板可以浮出多个组件，所以组件的 id 不等于面板的 id。
    const clicks = [];
    for (const id of ['pet', 'pet-plugin:pet']) {
      const button = document.createElement('button');
      button.className = 'rail-button';
      button.dataset.panel = id;
      button.click = () => clicks.push(id);
      document.body.appendChild(button);
    }
    host.floats.register('pet-plugin:pet', { label: '宠物', panel: 'pet' });
    host.floats.tearOff('pet-plugin:pet', node);
    panel.remove();

    host.floats.returnToPanel('pet-plugin:pet');
    assert.deepEqual(clicks, ['pet'], '打开登记时指定的面板，而不是去找与组件同名的面板');
  });

  it('收起不请求打开面板；面板还在时节点照样回原位', () => {
    const { document, host } = createFloatHost();
    const { panel, node } = createPanelContent(document);
    const railButton = document.createElement('button');
    const clicks = [];
    railButton.className = 'rail-button';
    railButton.dataset.panel = 'pet';
    railButton.click = () => clicks.push('open');
    document.body.appendChild(railButton);
    const dropped = [];
    host.floats.register('pet', { label: '宠物', onDetach: (droppedNode) => dropped.push(droppedNode) });

    host.floats.tearOff('pet', node);
    host.floats.close('pet');
    assert.equal(host.floats.isOpen('pet'), false);
    assert.equal(node.parentNode, panel, '面板还开着：收起后节点回到面板');
    assert.equal(panel.querySelector('.claw-float-placeholder'), null);

    host.floats.tearOff('pet', node);
    panel.remove();
    host.floats.close('pet');
    assert.equal(node.parentNode, null, '面板已关：节点随浮层一起移除');
    assert.deepEqual(dropped, [node]);
    assert.deepEqual(clicks, [], '收起不替用户打开面板');
  });

  it('插件提供 onReturn 时，回面板的方式由它决定', () => {
    const { document, host } = createFloatHost();
    const { panel, node } = createPanelContent(document);
    const returns = [];
    host.floats.register('pet', { label: '宠物', onReturn: () => returns.push('return') });
    host.floats.tearOff('pet', node);
    panel.remove();
    host.floats.returnToPanel('pet');
    assert.deepEqual(returns, ['return']);
  });

  it('该面板已是当前面板时不重复触发打开', () => {
    const { document, host, window } = createFloatHost();
    const { panel, node } = createPanelContent(document);
    const railButton = document.createElement('button');
    const clicks = [];
    railButton.className = 'rail-button';
    railButton.dataset.panel = 'pet';
    railButton.click = () => clicks.push('open');
    document.body.appendChild(railButton);
    host.floats.register('pet', { label: '宠物' });
    host.floats.tearOff('pet', node);
    panel.remove();
    window.activeFeaturePanel = 'pet';

    host.floats.returnToPanel('pet');
    assert.deepEqual(clicks, [], '面板已打开：再点一次 rail 按钮反而会把它关上');
  });

  it('外壳与占位的文案跟随界面语言', () => {
    const zh = createFloatHost(undefined, { language: 'zh' });
    const zhPanel = createPanelContent(zh.document);
    zh.host.floats.register('pet', { label: '宠物' });
    zh.host.floats.tearOff('pet', zhPanel.node);
    const zhShell = floatOf(zh.document).shell;
    const [zhReturn, zhClose] = zhShell.children[0].children;
    assert.equal(zhShell.attributes['aria-label'], '宠物');
    assert.equal(zhReturn.title, '放回面板');
    assert.equal(zhClose.title, '收起');
    const [zhPlaceholder] = zhPanel.panel.querySelectorAll('.claw-float-placeholder');
    assert.equal(zhPlaceholder.children[1].textContent, '「宠物」已在页面上');
    assert.equal(zhPlaceholder.children[2].textContent, '放回');

    const en = createFloatHost(undefined, { language: 'en' });
    const enPanel = createPanelContent(en.document);
    en.host.floats.register('pet', { label: 'Pet' });
    en.host.floats.tearOff('pet', enPanel.node);
    const enShell = floatOf(en.document).shell;
    const [enReturn, enClose] = enShell.children[0].children;
    assert.equal(enReturn.title, 'Return to panel');
    assert.equal(enClose.title, 'Dismiss');
    const [enPlaceholder] = enPanel.panel.querySelectorAll('.claw-float-placeholder');
    assert.equal(enPlaceholder.children[1].textContent, 'Pet is floating on the page');
    assert.equal(enPlaceholder.children[2].textContent, 'Return');
  });

  it('界面语言切换后，已在页面上的浮层文案跟着换，并通知插件重绘它的节点', () => {
    const { document, host, viewport, window } = createFloatHost(undefined, { language: 'zh' });
    const { panel, node } = createPanelContent(document);
    const notified = [];
    host.floats.register('pet', {
      label: () => (window.currentLanguage === 'en' ? 'Pet' : '宠物'),
      onLanguageChange: (floatingNode) => notified.push(floatingNode),
    });
    tearOffAt(host, node);
    // 经过一次拖动，落点提示才会被创建出来。
    const { shell } = floatOf(document);
    pointer(shell, 'pointerdown', { pointerId: 7, clientX: 340, clientY: 170, buttons: 1 });
    pointer(shell, 'pointermove', { pointerId: 7, clientX: 360, clientY: 180 });
    const zone = placeReturnZone(document, viewport);
    pointer(shell, 'pointerup', { pointerId: 7, clientX: 360, clientY: 180 });
    const [returnButton, closeButton] = shell.children[0].children;
    const [placeholder] = panel.querySelectorAll('.claw-float-placeholder');

    window.currentLanguage = 'en';
    host.refreshFloatingTexts();

    assert.equal(shell.attributes['aria-label'], 'Pet', '外壳名称：插件的 label 按新语言重新求值');
    assert.equal(returnButton.title, 'Return to panel');
    assert.equal(returnButton.attributes['aria-label'], 'Return to panel: Pet');
    assert.equal(closeButton.title, 'Dismiss');
    assert.equal(placeholder.children[1].textContent, 'Pet is floating on the page');
    assert.equal(placeholder.children[2].textContent, 'Return');
    assert.equal(zone.children[0].textContent, 'Drop here to return to the panel');
    assert.deepEqual(notified, [node], '插件被告知语言变了，可以重绘自己的节点');
  });
});

describe('ClawHost floats：拖动与位置记忆', () => {
  it('按住拖动移动浮层，拖出视口时停在可视范围内；松手后位置被记住', () => {
    const { document, host, storage, viewport } = createFloatHost();
    const { node } = createPanelContent(document);
    host.floats.register('pet', { label: '宠物' });
    tearOffAt(host, node);
    const { shell } = floatOf(document);

    pointer(shell, 'pointerdown', { pointerId: 7, clientX: 340, clientY: 170, buttons: 1 });
    pointer(shell, 'pointermove', { pointerId: 7, clientX: 342, clientY: 172 });
    assert.equal(visibleReturnZone(document), null, '按下后只挪了两三个像素（手抖）：还不算拖动，落点提示不出现');
    assert.deepEqual(positionOf(shell), { left: 300, top: 120 }, '还没开始拖动，浮层不动');

    pointer(shell, 'pointermove', { pointerId: 7, clientX: 390, clientY: 210 });
    assert.equal(shell.classList.contains('is-dragging'), true, '明显移动之后进入拖动');
    const zone = placeReturnZone(document, viewport);
    assert.equal(zone.classList.contains('is-visible'), true, '拖动时出现放回落点');
    assert.deepEqual(positionOf(shell), { left: 350, top: 160 }, '指针移动多少，浮层跟着移动多少');

    pointer(shell, 'pointermove', { pointerId: 7, clientX: -400, clientY: -400 });
    assert.deepEqual(positionOf(shell), { left: 0, top: ACTION_OVERHANG }, '拖出左上角：贴着视口边缘停住，动作钮不被裁掉');
    assert.equal(zone.classList.contains('is-active'), false, '不在落点上不高亮');
    const corner = { left: viewport.width - FLOAT_SIZE.width - ACTION_OVERHANG, top: viewport.height - FLOAT_SIZE.height };
    pointer(shell, 'pointermove', { pointerId: 7, clientX: viewport.width + 400, clientY: viewport.height + 400 });
    assert.deepEqual(positionOf(shell), corner, '拖出右下角：整块浮层仍在视口内');

    // 右下角在放回落点的范围内：挪回落点之外再松手，验证的是“普通松手”。
    pointer(shell, 'pointermove', { pointerId: 7, clientX: 240, clientY: 270 });
    const released = { left: 200, top: 220 };
    assert.deepEqual(positionOf(shell), released);
    assert.equal(zone.classList.contains('is-active'), false);
    pointer(shell, 'pointerup', { pointerId: 7, clientX: 240, clientY: 270 });
    assert.equal(shell.classList.contains('is-dragging'), false);
    assert.equal(zone.classList.contains('is-visible'), false, '松手后落点提示收起');
    assert.equal(host.floats.isOpen('pet'), true, '没放在落点上：继续浮着');
    assert.deepEqual(JSON.parse(storage.getItem(STATE_KEY)), { pet: { ...released, owner: null } }, '松手时的位置连同归属被记住');
  });

  it('原地按下再松开是一次点击：浮层里的内容照常收到它，浮层不拖动、不出落点提示，也不放回', () => {
    const { document, host, viewport } = createFloatHost();
    const { panel, node } = createPanelContent(document);
    host.floats.register('pet', { label: '宠物' });
    tearOffAt(host, node);
    const { shell } = floatOf(document);
    const emit = captureAwarePointer(shell);

    pointer(shell, 'pointerdown', { pointerId: 7, clientX: 340, clientY: 170, buttons: 1 });
    const rest = { x: viewport.width - 200, y: 170 };
    pointer(shell, 'pointermove', { pointerId: 7, clientX: rest.x, clientY: rest.y });
    // 面板收起时落点只是右侧很窄的一条：浮层此刻停在它的左边。
    const zone = placeReturnZone(document, viewport);
    zone.__rect = { left: viewport.width - 40, top: 0, width: 40, height: viewport.height };
    pointer(shell, 'pointerup', { pointerId: 7, clientX: rest.x, clientY: rest.y });
    assert.equal(host.floats.isOpen('pet'), true, '窄落点之外松手：浮层留下');
    const resting = positionOf(shell);

    // 面板展开后落点变宽，浮层此刻就停在落点范围里。在浮层里的内容上点一下。
    placeReturnZone(document, viewport);
    const received = [];
    node.addEventListener('pointerup', () => received.push('up'));
    emit(node, 'pointerdown', { pointerId: 8, clientX: rest.x, clientY: rest.y, buttons: 1 });
    assert.equal(shell.classList.contains('is-dragging'), false, '只按下还没移动：不算拖动');
    assert.equal(visibleReturnZone(document), null, '没有拖动，落点提示不出现');
    emit(node, 'pointerup', { pointerId: 8, clientX: rest.x, clientY: rest.y });

    assert.deepEqual(received, ['up'], '宿主没有接管指针：内容照常收到这次松开');
    assert.equal(host.floats.isOpen('pet'), true, '点一下不是放回：浮层继续留着');
    assert.deepEqual(positionOf(shell), resting, '没有移动，位置不变');
  });

  it('按下后指针一下划出浮层：拖动照样开始，在浮层之外松手也照常结束', () => {
    const { document, host, viewport } = createFloatHost();
    const { panel, node } = createPanelContent(document);
    host.floats.register('pet', { label: '宠物' });
    tearOffAt(host, node);
    const { shell } = floatOf(document);

    pointer(shell, 'pointerdown', { pointerId: 7, clientX: 340, clientY: 170, buttons: 1 });
    // 快速一甩：下一次移动事件已经落在浮层之外，派发给页面上的其他元素。
    panel.dispatch('pointermove', { pointerId: 7, clientX: 700, clientY: 500, buttons: 1 });
    assert.equal(shell.classList.contains('is-dragging'), true, '划出浮层的那次移动就被认作拖动');
    assert.deepEqual(positionOf(shell), { left: 660, top: 450 }, '浮层跟到指针上');

    placeReturnZone(document, viewport);
    panel.dispatch('pointerup', { pointerId: 7, clientX: 700, clientY: 500 });
    assert.equal(shell.classList.contains('is-dragging'), false, '在浮层之外松手，拖动照常结束');
    assert.equal(visibleReturnZone(document), null, '落点提示收起');
    assert.equal(host.floats.isOpen('pet'), true, '没放在落点上：继续浮着');
  });

  it('拖动过程中浮层被收回：这次拖动随之结束，不被当成放回，也不留下残留的监听', () => {
    const { document, host, viewport } = createFloatHost();
    const { panel, node } = createPanelContent(document);
    const railButton = document.createElement('button');
    const clicks = [];
    railButton.className = 'rail-button';
    railButton.dataset.panel = 'pet';
    railButton.click = () => clicks.push('open');
    document.body.appendChild(railButton);
    host.floats.register('pet', { label: '宠物' });
    tearOffAt(host, node);
    const { shell } = floatOf(document);

    pointer(shell, 'pointerdown', { pointerId: 7, clientX: 340, clientY: 170, buttons: 1 });
    pointer(shell, 'pointermove', { pointerId: 7, clientX: 360, clientY: 180 });
    // 整个视口都是落点：此刻松手的话会放回并打开面板。
    placeReturnZone(document, viewport).__rect = { left: 0, top: 0, width: viewport.width, height: viewport.height };

    assert.equal(host.floats.close('pet'), true);
    assert.equal(host.floats.isOpen('pet'), false);
    assert.equal(node.parentNode, panel, '收回后节点回到面板');
    assert.deepEqual(clicks, [], '收回不是用户放回：不替用户打开面板');
    assert.equal(documentPointerListeners(document), 0, '这次拖动的监听随浮层收回一并摘掉');
  });

  it('普通松手时先读取可见落点，再隐藏落点；隐藏后矩形归零不能误触发放回', () => {
    const { document, host, viewport } = createFloatHost();
    const { panel, node } = createPanelContent(document);
    host.floats.register('pet', { label: '宠物' });
    tearOffAt(host, node);
    const { shell } = floatOf(document);
    pointer(shell, 'pointerdown', { pointerId: 11, clientX: 340, clientY: 170, buttons: 1 });
    pointer(shell, 'pointermove', { pointerId: 11, clientX: 360, clientY: 190 });
    const zone = placeReturnZone(document, viewport);
    zone.__rect = { left: 0, top: 0, width: 40, height: viewport.height };
    zone.getBoundingClientRect = function getBoundingClientRect() {
      return this.classList.contains('is-visible') ? this.__rect : { left: 0, top: 0, width: 0, height: 0 };
    };

    pointer(shell, 'pointerup', { pointerId: 11, clientX: 360, clientY: 190 });

    assert.equal(host.floats.isOpen('pet'), true, '落点外松手后浮层保留');
    assert.notEqual(node.parentNode, panel, '被隐藏的零尺寸落点不能让浮层回到面板');
    assert.equal(zone.classList.contains('is-visible'), false);
  });

  it('拖到右栏落点上松手，节点放回面板', () => {
    const { document, host, viewport } = createFloatHost();
    const { panel, node } = createPanelContent(document);
    host.floats.register('pet', { label: '宠物' });
    tearOffAt(host, node);
    const { shell } = floatOf(document);

    pointer(shell, 'pointerdown', { pointerId: 7, clientX: 340, clientY: 170, buttons: 1 });
    pointer(shell, 'pointermove', { pointerId: 7, clientX: 360, clientY: 180 });
    const zone = placeReturnZone(document, viewport);
    pointer(shell, 'pointermove', { pointerId: 7, clientX: 380, clientY: 200 });
    assert.equal(zone.classList.contains('is-active'), false, '还没到落点：不高亮');

    const target = { clientX: viewport.width - 40, clientY: 300 };
    pointer(shell, 'pointermove', { pointerId: 7, ...target });
    assert.equal(zone.classList.contains('is-active'), true, '到达落点时高亮');
    pointer(shell, 'pointerup', { pointerId: 7, ...target });

    assert.equal(host.floats.isOpen('pet'), false);
    assert.equal(node.parentNode, panel, '松手即放回');
    assert.equal(zone.classList.contains('is-visible'), false);
  });

  it('浮层从放回区域内拉出后原地松手，不会把初始位置误判为放回', () => {
    const { document, host, viewport } = createFloatHost();
    const { panel, node } = createPanelContent(document);
    host.floats.register('pet', { label: '宠物' });
    node.__rect = { left: viewport.width - 180, top: 120, ...FLOAT_SIZE };

    // 面板中的猫位于右侧放回区域内；tearOff 接续面板里的同一次按压拖动。
    const pressed = { pointerId: 9, clientX: viewport.width - 100, clientY: 160, buttons: 1 };
    assert.equal(host.floats.tearOff('pet', node, pressed), true);
    const { shell } = floatOf(document);
    pointer(shell, 'pointerup', { pointerId: 9, clientX: pressed.clientX, clientY: pressed.clientY });

    assert.equal(host.floats.isOpen('pet'), true, '仅从右侧面板浮出并松手，猫应继续留在页面上');
    assert.notEqual(node.parentNode, panel, '自动复位不能把猫节点送回面板');
    assert.equal(shell.classList.contains('is-dragging'), false, '松手仍应结束初始拖动');
  });

  it('指针取消时只结束拖动，不把位于放回区域的浮层自动放回', () => {
    const { document, host, viewport } = createFloatHost();
    const { panel, node } = createPanelContent(document);
    host.floats.register('pet', { label: '宠物' });
    tearOffAt(host, node);
    const { shell } = floatOf(document);

    pointer(shell, 'pointerdown', { pointerId: 10, clientX: 340, clientY: 170, buttons: 1 });
    pointer(shell, 'pointermove', { pointerId: 10, clientX: 360, clientY: 180 });
    const zone = placeReturnZone(document, viewport);
    zone.__rect = { left: 0, top: 0, width: viewport.width, height: viewport.height };
    pointer(shell, 'pointercancel', { pointerId: 10, clientX: 360, clientY: 180 });

    assert.equal(shell.classList.contains('is-dragging'), false, '取消后清除拖动状态');
    assert.equal(zone.classList.contains('is-visible'), false, '取消后关闭放回提示');
    assert.equal(host.floats.isOpen('pet'), true, 'pointercancel 不是用户松手放回指令');
    assert.notEqual(node.parentNode, null, '猫节点仍由浮层持有');
    assert.notEqual(node.parentNode, panel, '猫没有被移回面板');
  });

  it('按在浮层内的控件上不触发拖动，控件的默认行为不被取消', () => {
    const { document, host } = createFloatHost();
    const { node } = createPanelContent(document);
    host.floats.register('pet', { label: '宠物' });
    host.floats.tearOff('pet', node);
    const { shell, bodyHost } = floatOf(document);
    const start = positionOf(shell);
    const control = document.createElement('button');
    node.appendChild(control);
    let prevented = 0;

    shell.dispatch('pointerdown', {
      button: 0,
      pointerId: 3,
      clientX: 100,
      clientY: 100,
      buttons: 1,
      composedPath: () => [control, node, bodyHost.shadowRoot, bodyHost, shell],
      preventDefault: () => { prevented += 1; },
    });
    assert.equal(shell.classList.contains('is-dragging'), false);
    pointer(shell, 'pointermove', { pointerId: 3, clientX: 400, clientY: 400 });
    assert.deepEqual(positionOf(shell), start, '按在控件上移动，浮层不跟着走');
    assert.equal(prevented, 0, '控件照常拿到这次按下');
  });

  it('面板占位上的「放回」与外壳上的动作钮都能收回浮层', () => {
    const { document, host } = createFloatHost();
    const { panel, node } = createPanelContent(document);
    host.floats.register('pet', { label: '宠物' });
    host.floats.tearOff('pet', node);
    const [placeholder] = panel.querySelectorAll('.claw-float-placeholder');
    placeholder.children[2].dispatch('click');
    assert.equal(node.parentNode, panel, '占位上的放回：节点回到面板');
    assert.equal(host.floats.isOpen('pet'), false);

    host.floats.tearOff('pet', node);
    const { shell } = floatOf(document);
    const [returnButton] = shell.children[0].children;
    returnButton.dispatch('click');
    assert.equal(node.parentNode, panel, '外壳上的放回：节点回到面板');
    host.floats.tearOff('pet', node);
    const [, closeButton] = floatOf(document).shell.children[0].children;
    closeButton.dispatch('click');
    assert.equal(host.floats.isOpen('pet'), false, '外壳上的收起：浮层离开页面');
    assert.equal(node.parentNode, panel, '面板还开着，收起后节点仍在面板里');
  });

  it('重新加载页面后，登记时提供 restore 的组件按记住的位置重建', async () => {
    const first = createFloatHost();
    const { node } = createPanelContent(first.document);
    first.host.floats.register('pet', { label: '宠物' });
    first.host.floats.tearOff('pet', node);
    const remembered = positionOf(floatOf(first.document).shell);

    const second = createFloatHost(first.storage);
    const rebuilt = second.document.createElement('section');
    let restoreCalls = 0;
    second.host.floats.register('pet', { label: '宠物', restore: () => { restoreCalls += 1; return rebuilt; } });
    await settle();

    assert.equal(second.host.floats.isOpen('pet'), true);
    const { bodyHost } = floatOf(second.document);
    assert.equal(rebuilt.parentNode, bodyHost.shadowRoot, '重建的节点由浮层持有');
    assert.deepEqual(positionOf(floatOf(second.document).shell), remembered);
    assert.equal(restoreCalls, 1);
  });

  it('重新加载后无法重建（没有 restore）的组件不再浮出，记住的状态被清除', async () => {
    const first = createFloatHost();
    const { node } = createPanelContent(first.document);
    first.host.floats.register('pet', { label: '宠物' });
    first.host.floats.tearOff('pet', node);
    assert.notEqual(first.storage.getItem(STATE_KEY), '{}');

    const second = createFloatHost(first.storage);
    second.host.floats.register('pet', { label: '宠物' });
    await settle();

    assert.equal(second.host.floats.isOpen('pet'), false);
    assert.equal(second.storage.getItem(STATE_KEY), '{}');
  });
});

describe('ClawHost floats：归属与校验', () => {
  it('插件卸载时它的浮动节点一并离开页面，记住的位置被清除', async () => {
    const { document, host, storage } = createFloatHost();
    const { panel, node } = createPanelContent(document);
    panel.remove();
    await host.activatePlugin('pet-plugin', {
      id: 'pet-plugin',
      mount(api) {
        api.floats.register('pet', { label: '宠物' });
        api.floats.tearOff('pet', node);
      },
    });
    assert.equal(host.floats.isOpen('pet'), true);
    assert.equal(JSON.parse(storage.getItem(STATE_KEY)).pet.owner, 'pet-plugin', '记住的位置带上归属它的插件');

    await host.unloadPlugin('pet-plugin');
    assert.equal(host.floats.isOpen('pet'), false);
    assert.equal(document.querySelector('.claw-float'), null, '浮动外壳离开页面');
    assert.equal(node.isConnected, false, '面板已关：浮动节点随插件卸载移除');
    assert.equal(host.floats.getAll().length, 0, '没有残留的浮动组件登记');
    assert.equal(storage.getItem(STATE_KEY), '{}');
  });

  it('mount 抛错回滚时，本轮登记的浮动组件一并收回', async () => {
    const { document, host } = createFloatHost();
    const { node } = createPanelContent(document);
    await assert.rejects(
      host.activatePlugin('pet-plugin', {
        id: 'pet-plugin',
        mount(api) {
          api.floats.register('pet', { label: '宠物' });
          api.floats.tearOff('pet', node);
          throw new Error('boom');
        },
      }),
      /boom/,
    );
    assert.equal(host.floats.isOpen('pet'), false);
    assert.equal(document.querySelector('.claw-float'), null);
    assert.equal(host.floats.getAll().length, 0, '没有残留的浮动组件登记');
  });

  it('未登记的组件不能浮出；缺少名称或重复登记被拒绝，且不改动节点', () => {
    const { document, host } = createFloatHost();
    const { panel, node } = createPanelContent(document);
    assert.equal(host.floats.tearOff('ghost', node), false);
    assert.throws(() => host.floats.register('', { label: '宠物' }), /id is required/);
    assert.throws(() => host.floats.register('pet', {}), /needs a label/);
    host.floats.register('pet', { label: '宠物' });
    assert.throws(() => host.floats.register('pet', { label: '宠物' }), /already registered/);
    assert.equal(node.parentNode, panel);
    assert.equal(document.querySelector('.claw-float'), null);
  });
});

describe('ClawHost floats：与界面语言切换的衔接', () => {
  it('切换界面语言（applyLanguage）后，页面上浮层的文案跟着换，并通知插件', async () => {
    const document = createDomHarness().document;
    patchTree(document);
    // applyLanguage 会重写这几个静态控件的文字：先把它们建出来。
    for (const id of [
      'theme-toggle', 'language-toggle', 'restart-agent-action', 'stop-agent-action',
      'delete-agent-action', 'delete-project-action', 'current-agent-name',
    ]) {
      const element = document.createElement('button');
      element.id = id;
      document.body.appendChild(element);
    }
    // 宿主读的是 classic 相的全局 currentLanguage；这里按同样的方式取值。
    const language = { current: () => 'zh' };
    await withP2EsmCase({
      globals: { document },
      classic: (sandbox) => {
        // 生产里这两个状态键由 app-core 在 classic 相注册，域模块认领时吸收。
        sandbox.KernelState.defineKey('i18n-environment', 'currentLanguage', 'zh');
        sandbox.KernelState.defineKey('i18n-environment', 'currentTheme', 'dark');
        sandbox.loadSource('public/src/modules/claw-host.js');
        sandbox.renderAgentList = () => {};
        sandbox.renderFeaturePanel = () => {};
        sandbox.renderCurrentMainView = () => {};
      },
    }, async (c) => {
      const host = c.window.ClawHost;
      const { panel, node } = createPanelContent(document);
      const notified = [];
      host.floats.register('pet', {
        label: () => (language.current() === 'en' ? 'Pet' : '宠物'),
        onLanguageChange: (floatingNode) => notified.push(floatingNode),
      });
      tearOffAt(host, node);
      const { shell } = floatOf(document);
      assert.equal(shell.attributes['aria-label'], '宠物');

      const environment = await c.load('public/src/modules/i18n-environment-state.js');
      language.current = environment.getCurrentLanguage;
      environment.setCurrentLanguage('en');
      environment.applyLanguage();

      assert.equal(shell.attributes['aria-label'], 'Pet', '外壳名称跟着界面语言变');
      assert.equal(shell.children[0].children[0].title, 'Return to panel', '动作钮的提示跟着变');
      assert.equal(panel.querySelector('.claw-float-placeholder').children[2].textContent, 'Return', '面板里的占位跟着变');
      assert.deepEqual(notified, [node], '插件被告知语言变了');
    });
  });
});

describe('ClawHost floats：刷新后恢复的触发', () => {
  /** 带着上一页留下的浮动状态新建宿主。 */
  function reloadWith(state) {
    const first = createFloatHost();
    first.storage.setItem(STATE_KEY, JSON.stringify(state));
    return createFloatHost(first.storage);
  }

  it('插件名下有记住的浮动组件时，声明它的面板会提前装载它', async () => {
    const { host } = reloadWith({ pet: { left: 40, top: 60, owner: 'pet-plugin' } });

    host.panels.declare('pet-panel', { title: '宠物' }, { pluginId: 'pet-plugin', url: '/plugins/pet/index.js' });
    host.panels.declare('other-panel', { title: '其他' }, { pluginId: 'other-plugin', url: '/plugins/other/index.js' });

    assert.equal(host.getPluginLoadState('pet-plugin'), 'loading', '没等面板被打开就开始装载');
    assert.equal(host.getPluginLoadState('other-plugin'), null, '没有浮动组件的插件仍按需装载');
    // 夹具里没法真正导入模块：等这次装载落定，不把进行中的 promise 留给后面的用例。
    await settle();
  });

  it('插件成功激活后，它名下已不再登记的浮动组件记忆被清除', async () => {
    const { document, host, storage } = reloadWith({
      pet: { left: 40, top: 60, owner: 'pet-plugin' },
      gone: { left: 1, top: 2, owner: 'pet-plugin' },
    });
    const node = document.createElement('section');
    await host.activatePlugin('pet-plugin', {
      id: 'pet-plugin',
      mount(api) {
        api.floats.register('pet', { label: '宠物', restore: () => node });
      },
    });
    await settle();

    assert.deepEqual(
      JSON.parse(storage.getItem(STATE_KEY)),
      { pet: { left: 40, top: 60, owner: 'pet-plugin' } },
      '仍在登记的组件记忆保留，其余清掉',
    );
  });

  it('插件激活失败时保留记忆，下次加载照常重试恢复', async () => {
    const saved = { pet: { left: 40, top: 60, owner: 'pet-plugin' } };
    const { document, host, storage } = reloadWith(saved);
    const node = document.createElement('section');
    await assert.rejects(
      host.activatePlugin('pet-plugin', {
        id: 'pet-plugin',
        mount(api) {
          api.floats.register('pet', { label: '宠物', restore: () => node });
          throw new Error('boom');
        },
      }),
      /boom/,
    );
    await settle();

    assert.deepEqual(JSON.parse(storage.getItem(STATE_KEY)), saved);
  });
});
