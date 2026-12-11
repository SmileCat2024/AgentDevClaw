// Runs the production HTML, Markdown click handler, panel host and built React panel.
// All IO is intercepted in Chromium; no running Claw service or user data is used.
// Run after npm run build:react-panels: node test/workspace-files-browser-check.mjs
/* global requestAnimationFrame, getComputedStyle */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';

const root = path.resolve(import.meta.dirname, '..');
const origin = 'http://claw-fixture.localhost';
const panelModule = '/src/react-panels-dist/workspace-files/index.js';
const vendor = {
  '/vendor/marked/lib/': 'marked/lib',
  '/vendor/hljs/': '@highlightjs/cdn-assets',
  '/vendor/github-markdown-css/': 'github-markdown-css',
  '/vendor/katex/dist/': 'katex/dist',
  '/vendor/diff2html/bundles/': 'diff2html/bundles',
};
const workspace = {
  id: 'programming-helper', name: 'Programming Helper', source: 'prebuilt', status: 'running',
  connected: true, runtime_session_id: 'rt-a', defaultAgentId: 'main',
  agents: [{ id: 'main', displayName: 'Programming Helper' }],
  workspace_sessions: { activeSessionId: 's1', sessions: [{ id: 's1', workspaceAgentId: 'main', title: 'Fixture' }] },
  workspace_state: { forms: {}, openDirectory: '', updatedAt: null }, workspace_data: {},
  active_workspace_session_id: 's1', active_workspace_agent_name: 'Programming Helper',
  sidebarSessionsPolicy: 'visible', sessionOps: true, message_count: 2,
};
const tableSpec = {
  version: 1,
  nodes: [{
    type: 'table', caption: '发布前检查 · 演示数据', sortable: true, filterable: true,
    columns: [{ key: 'module', label: '模块' }, { key: 'status', label: '状态' }],
    rows: [{ module: '文件面板', status: '待复核' }, { module: '对话渲染', status: '已通过' }],
  }],
};
const messages = [
  { role: 'user', content: 'Show a file' },
  { role: 'assistant', content: [
    '[Preview example](./example.js) · [Go to line 80](./example.js#L80)',
    '```rich-ui\n' + JSON.stringify(tableSpec) + '\n```',
  ].join('\n\n') },
];
const filePath = 'D:/fixture with spaces/源/example.js';
const entry = { path: 'example.js', absolutePath: filePath, name: 'example.js', kind: 'file', supported: true };
const folderPath = 'D:/fixture with spaces/子目录';
const folder = { path: '子目录', absolutePath: folderPath, name: '子目录', kind: 'directory' };
let transcriptVersion = 'fixture.1';
let submitted = null;

const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
const loadGate = Promise.withResolvers();
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(5000);
  // Stub only the native edge: production code still handles the drop and reply.
  await page.addInitScript(() => {
    const bridge = new EventTarget();
    (window.chrome ??= {}).webview = bridge;
    window.enableDesktopDropFixture = (references) => {
      bridge.postMessageWithAdditionalObjects = (message, files) => {
        const { kind, id } = JSON.parse(message);
        if (files.length !== 1 || files[0].name !== 'example.js') throw new Error('Expected the original dropped File');
        queueMicrotask(() => bridge.dispatchEvent(new MessageEvent('message', { data: { kind, id, references } })));
      };
    };
  });
  const errors = [];
  const reads = [];
  let content = 'const previewVersion = 1;';
  let heldRead = null;
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    const { pathname } = url;
    const json = data => route.fulfill({ json: data });
    if (pathname === '/protoclaw/auth/status') return json({ enabled: false, authenticated: true });
    if (pathname === '/protoclaw/get_connected_agents') return json([workspace, {
      id: 'rt-a', source: 'child', parent_id: 'programming-helper', name: 'Fixture',
      status: 'running', connected: true, sessionId: 's1', message_count: 2,
    }]);
    if (pathname === '/api/agents') return json({ agents: [{ id: 'rt-a', name: 'Fixture', connected: true, messageCount: 2, sessionId: 's1' }] });
    if (pathname === '/protoclaw/agent_detail') return json({ ok: true, agent: workspace });
    if (pathname === '/api/agents/rt-a/message-sync') {
      return json(url.searchParams.get('from') === transcriptVersion
        ? { messageSync: { kind: 'unchanged', version: transcriptVersion } }
        : { messageSync: { kind: 'snapshot', version: transcriptVersion }, messages, timestamps: messages.map(() => null) });
    }
    if (pathname === '/api/agents/rt-a/user-turn') {
      submitted = route.request().postDataJSON();
      return json({ success: true, delivery: 'input' });
    }
    if (pathname === '/protoclaw/workspace-files/list') return json({ ok: true, entries: [folder, entry] });
    if (pathname === '/protoclaw/workspace-files/read') {
      reads.push(route.request().postDataJSON());
      const response = { ok: true, kind: 'text', content };
      if (heldRead) {
        const gate = heldRead;
        heldRead = null;
        gate.arrived.resolve();
        await gate.release.promise;
      }
      return json(response);
    }
    if (pathname === '/protoclaw/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
    if (pathname.startsWith('/api/') || pathname.startsWith('/protoclaw/')) return json({ ok: true });
    if (pathname === panelModule) await loadGate.promise;
    const prefix = Object.keys(vendor).find(key => pathname.startsWith(key));
    const pickerOverride = pathname === '/src/modules/file-reference-picker.js'
      ? process.env.CLAW_FILE_REFERENCE_PICKER_FIXTURE : null;
    const file = pickerOverride || (prefix
      ? path.join(root, 'node_modules', vendor[prefix], pathname.slice(prefix.length))
      : path.join(root, 'public', pathname === '/' ? 'index.html' : pathname));
    try {
      if (path.extname(file) === '.js') {
        return route.fulfill({ contentType: 'text/javascript', body: await fs.readFile(file) });
      }
      return await route.fulfill({ path: file });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return route.fulfill({ status: 404 });
    }
  });

  await page.goto(origin, { waitUntil: 'commit' });
  const chat = page.locator('#chat-container');
  const link = chat.getByRole('link', { name: 'Preview example' }).first();
  const lineLink = chat.getByRole('link', { name: 'Go to line 80' }).first();
  const panel = page.locator('#feature-panel');
  const preview = panel.locator('.wf-code');
  const waitForContent = expected => preview.filter({ hasText: expected }).waitFor({ state: 'visible' });
  await link.waitFor();
  // Supply the selected session through the same view-state boundary as runtime selection.
  await page.evaluate(async () => {
    const { applySessionViewPatch } = await import('/src/modules/session-view-state.js');
    applySessionViewPatch({ identity: { agentId: 'programming-helper', sessionId: 's1' } });
  });
  assert.equal(await panel.evaluate(el => el.classList.contains('open')), false, 'files panel starts closed');
  await link.click();
  await panel.locator('[aria-label="正在加载文件面板"]').waitFor({ state: 'attached' }).catch(async error => {
    throw new Error(JSON.stringify({ link: await link.getAttribute('data-file-path'), errors, body: await panel.innerText(), identity: await page.evaluate(() => globalThis.getCurrentSessionViewIdentity?.()) }), { cause: error });
  });
  // The host has committed its container and processed the open request before import resolves.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.deepEqual(reads, []);
  loadGate.resolve();
  await panel.locator('.wf-tree').waitFor({ state: 'attached' });
  assert.equal(await panel.evaluate(el => el.classList.contains('open')), true, 'the single click opened the panel');
  await waitForContent(content).catch(error => {
    throw new Error(`Opening the panel once must also display the requested file (reads: ${JSON.stringify(reads)})`, { cause: error });
  });
  assert.deepEqual(reads, [{ agentId: 'programming-helper', sessionId: 's1', path: 'example.js' }]);
  console.log('Cold open: one Markdown click opens the panel and reads the requested file once');

  // Check actual styles in the booted page, not just the presence of tab buttons.
  // The file panel must still be styled without the retired interaction panel.
  assert.equal(await page.locator('link[href$="/generative-ui.css"]').count(), 0);
  const richBlock = chat.locator('claw-rich-ui').filter({ visible: true }).last();
  const table = richBlock.getByRole('table', { name: tableSpec.nodes[0].caption });
  const search = richBlock.locator('input[type="search"]');
  const fileTab = panel.getByRole('tab', { name: 'example.js', exact: true });
  const styleFailures = [];
  for (const theme of ['dark', 'light']) {
    await page.evaluate(theme => { document.body.dataset.theme = theme; }, theme);
    await search.fill('待复核');
    await table.locator('tbody tr').filter({ hasText: '对话渲染' }).waitFor({ state: 'detached' });
    assert.match(await table.locator('tbody').innerText(), /文件面板/);
    const filter = await search.evaluate(el => ({
      focused: el.matches(':focus-visible'),
      outline: getComputedStyle(el).outlineStyle,
      wrapperShadow: getComputedStyle(el.parentElement).boxShadow,
    }));
    if (!filter.focused || filter.outline !== 'none' || filter.wrapperShadow === 'none') {
      styleFailures.push(`${theme}: search must show only the outer focus ring: ${JSON.stringify(filter)}`);
    }
    const caption = await table.locator('caption').evaluate(el => ({
      top: parseFloat(getComputedStyle(el).paddingTop),
      bottom: parseFloat(getComputedStyle(el).paddingBottom),
    }));
    if (caption.bottom < 8 || caption.bottom !== caption.top) {
      styleFailures.push(`${theme}: caption needs balanced vertical spacing: ${JSON.stringify(caption)}`);
    }
    const tab = await fileTab.evaluate(el => {
      const item = el.parentElement;
      const close = item.querySelector('button[aria-label]');
      const style = getComputedStyle(item);
      return {
        selected: el.getAttribute('aria-selected'), display: style.display, radius: style.borderTopLeftRadius,
        close: close && getComputedStyle(close).display,
      };
    });
    // A flex item with display:inline-grid is blockified to grid in Chromium.
    if (tab.selected !== 'true' || tab.display !== 'flex' || parseFloat(tab.radius) === 0 || tab.close !== 'grid') {
      styleFailures.push(`${theme}: selected file tab must retain its layout, shape and close control: ${JSON.stringify(tab)}`);
    }
    await search.clear();
  }
  assert.deepEqual(styleFailures, []);
  console.log('Rich UI + file panel: one filter focus ring, balanced caption spacing, and styled file tabs in both themes');

  content = 'const previewVersion = 2;';
  await panel.getByRole('tab', { name: '文件树' }).click();
  await panel.getByRole('button', { name: 'example.js', exact: true }).click();
  await waitForContent(content);
  assert.equal(reads.length, 2, 'opening the existing file from the tree reads it again');
  assert.equal(await panel.getByRole('tab', { name: 'example.js', exact: true }).count(), 1);
  console.log('Tree reopen: refreshed contents in the same tab');

  content = ['const previewVersion = 3;', ...Array.from({ length: 140 }, (_, i) => `// fixture ${i + 2}`)].join('\n');
  await lineLink.click();
  await waitForContent('const previewVersion = 3;');
  assert.equal(reads.length, 3, 'opening the existing file from the chat link reads it again');
  assert.equal(await panel.getByRole('tab', { name: 'example.js', exact: true }).count(), 1);
  const scrolledLine = await panel.locator('.wf-code-wrap').evaluate(el => {
    const lineHeight = parseFloat(getComputedStyle(el.querySelector('.wf-gutter')).lineHeight);
    return Math.round(el.scrollTop / lineHeight) + 1;
  });
  assert.equal(scrolledLine, 80, 'the link lands on the requested line in the refreshed preview');
  console.log('Link reopen: refreshed contents and line navigation in the same tab');

  const firstRefresh = { arrived: Promise.withResolvers(), release: Promise.withResolvers() };
  heldRead = firstRefresh;
  try {
    content = 'const previewVersion = 4;';
    const olderRequest = page.waitForRequest(request => new URL(request.url()).pathname === '/protoclaw/workspace-files/read');
    await link.click();
    const older = await olderRequest;
    await firstRefresh.arrived.promise;
    content = 'const previewVersion = 5;';
    await link.click();
    await waitForContent(content);
    const olderFinished = page.waitForEvent('requestfinished', { predicate: request => request === older });
    firstRefresh.release.resolve();
    await olderFinished;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.match(await preview.innerText(), /previewVersion = 5;/, 'a late older response must not overwrite the latest refresh');
    assert.equal(reads.length, 5);
  } finally {
    firstRefresh.release.resolve();
  }
  console.log('Overlapping opens: a late response does not replace the newest preview');

  await page.evaluate(async () => {
    const { selectEditableConversation } = await import('/src/modules/conversation-visit.js');
    selectEditableConversation({ agentId: 'programming-helper', sessionId: 's1' });
  });
  await panel.getByRole('tab', { name: '文件树' }).click();
  const input = page.locator('#input-persistent');
  const fileRow = panel.getByRole('button', { name: 'example.js', exact: true });
  const chips = page.locator('.user-input-card .file-ref-chip');
  const chip = chips.filter({ hasText: 'example.js' });
  const folderRow = panel.getByRole('button', { name: '子目录', exact: true });
  const folderChip = chips.filter({ hasText: '子目录' });
  await input.dispatchEvent('drop', { dataTransfer: await page.evaluateHandle(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(['fixture'], 'example.js', { type: 'text/plain' }));
    return transfer;
  }) });
  assert.equal(await chip.count(), 0, 'browser drops without original paths are not references');
  await page.evaluate(path => window.enableDesktopDropFixture([{ path }]), filePath);
  await input.dispatchEvent('drop', { dataTransfer: await page.evaluateHandle(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(['fixture'], 'example.js', { type: 'text/plain' }));
    return transfer;
  }) });
  try {
    await chip.waitFor();
  } catch (error) {
    const toast = await page.getByText(/未取得可引用的本地文件路径|No local file path to reference/).count();
    throw new Error(`Desktop reply with an absolute file path was not attached (missing-path toast: ${toast})`, { cause: error });
  }
  assert.equal(await chip.getAttribute('title'), filePath);
  await chip.getByRole('button').click();
  await chip.waitFor({ state: 'detached' });
  console.log('Desktop bridge reply: ordinary file attaches to the composer');
  await fileRow.dragTo(input);
  await chip.waitFor();
  assert.equal(await chip.getAttribute('title'), filePath);
  await chip.getByRole('button').click();
  await chip.waitFor({ state: 'detached' });
  await fileRow.dragTo(input);
  await chip.waitFor();
  await folderRow.dragTo(input);
  await folderChip.waitFor();
  assert.equal(await folderChip.getAttribute('title'), folderPath);
  for (const theme of ['dark', 'light']) {
    const colors = await chip.evaluate((el, theme) => {
      document.body.dataset.theme = theme;
      const sessionChip = el.cloneNode(true);
      sessionChip.classList.remove('file-ref-chip');
      el.after(sessionChip);
      const colors = [getComputedStyle(el).color, getComputedStyle(sessionChip).color];
      sessionChip.remove();
      return colors;
    }, theme);
    assert.notEqual(colors[0], colors[1], `file and session chips must differ in ${theme} theme`);
  }
  await input.fill('看看这个文件');
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/user-turn')),
    input.press('Enter'),
  ]);
  await chip.waitFor({ state: 'detached' });
  assert.deepEqual(submitted?.metadata?.['file-reference'], [{ path: filePath }, { path: folderPath, kind: 'directory' }]);
  assert.equal(submitted?.images, undefined, 'a file reference is not an upload');
  assert.equal(submitted?.text, '看看这个文件');

  messages.push({ role: 'system', source: 'file-reference', content: 'file pointer',
    tag: { kind: 'file-reference', references: [{ path: filePath }, { path: folderPath, kind: 'directory' }] } }, { role: 'user', content: '看看这个文件' });
  transcriptVersion = 'fixture.2';
  await page.reload({ waitUntil: 'commit' });
  const sentRow = chat.locator('.message-row.user').filter({ hasText: '看看这个文件' });
  const historicalLink = sentRow.getByRole('link', { name: 'example.js', exact: true });
  await historicalLink.waitFor();
  await page.evaluate(async () => {
    const { applySessionViewPatch } = await import('/src/modules/session-view-state.js');
    applySessionViewPatch({ identity: { agentId: 'programming-helper', sessionId: 's1' } });
  });
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const readCount = reads.length;
  await chat.getByRole('button', { name: '子目录', exact: true }).click();
  await page.waitForFunction(async expected => await navigator.clipboard.readText() === expected, folderPath);
  assert.equal(reads.length, readCount, 'copying a folder path does not try to preview it');
  await historicalLink.click();
  await waitForContent(content);
  assert.deepEqual(reads.at(-1), { agentId: 'programming-helper', sessionId: 's1', path: filePath });
  console.log('File reference: real tree drag, removal, send without upload, and open from a reloaded transcript');
  assert.deepEqual(errors, []);
} finally {
  loadGate.resolve();
  await browser.close();
}
