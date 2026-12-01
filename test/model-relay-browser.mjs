// Opt-in browser smoke: two isolated full Claw instances, one fake model provider.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import express from 'express';
import { chromium } from 'playwright';

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test('two Claws discover native formats, add a preset and keep it across renaming and deleting keys', { timeout: 30_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'claw-relay-ui-'));
  const children = [];
  let browser, provider;
  t.after(async () => {
    await browser?.close();
    await Promise.all(children.map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
      try { await exited; } finally { clearTimeout(timer); }
    }));
    if (provider) {
      const closed = once(provider, 'close');
      provider.close();
      provider.closeAllConnections();
      await closed;
    }
    await rm(root, { recursive: true, force: true });
  });
  const app = express();
  const received = [];
  const text = 'hello from the sharing host';
  const frame = (data) => 'data: ' + JSON.stringify(data) + '\n\n';
  app.use(express.json());
  app.post('/v1/chat/completions', (req, res) => {
    received.push({ key: req.get('Authorization'), model: req.body.model });
    const chunk = { id: 'fixture', object: 'chat.completion.chunk', created: 1, model: req.body.model,
      choices: [{ index: 0, delta: { content: text }, finish_reason: 'stop' }] };
    res.type('text/event-stream').end(frame(chunk) + 'data: [DONE]\n\n');
  });
  app.post('/v1/responses', (req, res) => {
    received.push({ key: req.get('Authorization'), model: req.body.model, store: req.body.store, hint: req.get('x-codex-routing-hint') });
    res.type('text/event-stream').end(
      frame({ type: 'response.created', response: { id: 'fixture', object: 'response', status: 'in_progress', output: [] } })
      + frame({ type: 'response.output_item.added', output_index: 0, item: { id: 'msg_fixture', type: 'message', role: 'assistant', content: [] } })
      + frame({ type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } })
      + frame({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: text })
      + frame({ type: 'response.completed', response: { status: 'completed', output: [] } }),
    );
  });
  app.post('/v1/messages', (req, res) => {
    received.push({ key: req.get('x-api-key'), model: req.body.model });
    res.type('text/event-stream').end([
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
      { type: 'message_stop' },
    ].map((event) => 'event: ' + event.type + '\n' + frame(event)).join(''));
  });
  provider = app.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const baseUrl = 'http://127.0.0.1:' + provider.address().port + '/v1';
  const ports = new Set();
  const getPort = async () => {
    let port;
    do { port = await freePort(); } while (ports.has(port));
    ports.add(port);
    return port;
  };
  async function start(label, presets) {
    const dir = join(root, label);
    await mkdir(dir);
    const fixtures = { 'presets.json': presets, 'default.json': { defaultModel: {}, agent: {} },
      'auth.json': {}, 'im-workspace.config.json': {}, 'qqbot.config.json': {}, 'weixin-bot.config.json': {},
      'wecom-bot.config.json': {}, 'rokid.config.json': {}, 'mcp-gateway.json': {}, 'remote-claw.json': {} };
    await Promise.all(Object.entries(fixtures).map(([file, value]) => writeFile(join(dir, file), JSON.stringify(value))));
    if (label === 'sharing') {
      await mkdir(join(dir, 'oauth-tokens'));
      await writeFile(join(dir, 'oauth-tokens/codex-fixture.json'), JSON.stringify({ access_token: 'fixture-oauth', last_refresh: new Date().toISOString() }));
    }
    const port = await getPort();
    const viewerPort = await getPort();
    const uds = process.platform === 'win32' ? `\\\\.\\pipe\\claw-relay-ui-${process.pid}-${port}` : join(dir, 'viewer.sock');
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(AGENTDEV_|PROTOCLAW_|CLAW_)/.test(name) && !/^(http|https|all|no)_proxy$/i.test(name)));
    Object.assign(env, { PORT: String(port), AGENTDEV_VIEWER_PORT: String(viewerPort), AGENTDEV_UDS_PATH: uds, AGENTDEV_DATA_DIR: dir });
    const child = spawn(process.execPath, ['server.js'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    children.push(child);
    t.diagnostic(`${label}: pid=${child.pid} HTTP=${port} Viewer=${viewerPort} UDS=${uds} data=${dir}`);
    let output = '';
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(label + ' did not start:\n' + output)), 7000);
      const collect = (chunk) => {
        output += chunk;
        if (output.includes(`product ui: http://127.0.0.1:${port}`)) { clearTimeout(timer); resolve(); }
      };
      child.stdout.on('data', collect);
      child.stderr.on('data', collect);
      child.once('exit', (code) => { clearTimeout(timer); reject(new Error(label + ' exited ' + code + ':\n' + output)); });
    });
    return { dir, origin: 'http://127.0.0.1:' + port };
  }
  const sharing = await start('sharing', {
    providers: [{ name: 'fixture', apiKey: 'fixture-upstream', endpoints: { openai: baseUrl, anthropic: baseUrl } },
      { name: 'codex-fixture', authType: 'oauth-codex', endpoints: { openai: baseUrl } }],
    presets: [
      { name: 'A Chat', providerName: 'fixture', protocol: 'openai', model: 'chat-upstream' },
      { name: 'B Responses', providerName: 'codex-fixture', protocol: 'openai', apiSurface: 'responses', model: 'responses-upstream' },
      { name: 'C Messages', providerName: 'fixture', protocol: 'anthropic', model: 'messages-upstream' },
    ],
  });
  const consuming = await start('consuming', {});
  browser = await chromium.launch();
  async function open({ origin }, colorScheme, { enableAuth = true } = {}) {
    const context = await browser.newContext({ colorScheme, permissions: ['clipboard-read', 'clipboard-write'] });
    if (enableAuth) {
      const auth = await context.request.put(origin + '/protoclaw/auth/config', { headers: { Origin: origin }, data: { enabled: true, password: 'fixture-pass' } });
      assert.equal(auth.status(), 200);
    }
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(origin);
    await page.locator('#settings-toggle').click();
    await page.locator('#settings-flyout-config').click();
    await page.locator('.ph-settings-tab[data-tab="claw-remote"]').click();
    return page;
  }
  const owner = await open(sharing, 'dark');
  // Codex 页 banner 的「管理账号」与远程页的「配置模型共享」是同规格按钮：同高、同内边距、同字号。
  // 页签打开后设置会重渲染几次（配置加载、目录刷新）；节点正被替换的瞬间读到的是 0 高、空样式，等它落定再读。
  const entryButtonSpec = async (page, action) => {
    const button = page.locator('.settings-connection-row > [data-action="' + action + '"]');
    const read = () => button.evaluate((el) => { const style = el.ownerDocument.defaultView.getComputedStyle(el); const box = el.getBoundingClientRect();
      return { height: box.height, padding: style.padding, fontSize: style.fontSize }; });
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const spec = await read();
      if (spec.height > 0 && spec.padding) return spec;
      await page.waitForTimeout(100);
    }
    return read();
  };
  const modelSharingButton = await entryButtonSpec(owner, 'modelSettings.openRelaySharing');
  await owner.locator('.ph-settings-tab[data-tab="codex"]').click();
  assert.deepEqual(await entryButtonSpec(owner, 'modelSettings.openCodexConnections'), modelSharingButton);
  await owner.locator('.ph-settings-tab[data-tab="claw-remote"]').click();
  // 使用端不开启访问保护：连接与调用远端模型不以此为前提。
  const consumer = await open(consuming, 'light', { enableAuth: false });
  await owner.bringToFront();
  // 共享配置收在「远程Claw模型」卡的子页里，与 Codex 账号管理同构。
  await owner.locator('[data-action="modelSettings.openRelaySharing"]').click();
  assert.equal(await owner.locator('[data-action="modelSettings.closeRelaySharing"]').count(), 1);
  const rows = owner.locator('.sharing-key-row');
  // Key 是显式添加的列表：开启共享不会隐式生成 Key，没有 Key 时模型接口对任何请求都关闭。
  await owner.locator('[data-action="modelSettings.toggleRelaySharing"]').click();
  await owner.locator('[data-action="modelSettings.toggleRelaySharing"]').filter({ hasText: /Stop sharing|关闭共享/ }).waitFor();
  assert.equal(await rows.count(), 0);
  const catalog = (apiKey) => fetch(sharing.origin + '/model-api/v1/models',
    apiKey ? { headers: { Authorization: 'Bearer ' + apiKey } } : {});
  assert.equal((await catalog()).status, 403);
  // 每行默认掩码显示 Key；「显示」后就地换成明文，「复制」走系统剪贴板。
  async function addKey(name) {
    const created = owner.waitForResponse((res) => res.url().endsWith('/model_relay/keys') && res.request().method() === 'POST');
    await owner.locator('[data-action="modelSettings.addSharingKey"]').click();
    assert.equal((await created).status(), 200);
    const row = rows.filter({ hasText: new RegExp('^' + name) });
    await row.waitFor();
    const value = row.locator('.sharing-key-value');
    assert.ok((await value.textContent()).startsWith('•'), 'new key is masked');
    await row.locator('[data-action="modelSettings.toggleSharingKeyVisibility"]').click();
    const apiKey = (await value.textContent()).trim();
    assert.match(apiKey, /^claw_[a-f0-9]{64}$/);
    await row.locator('[data-action="modelSettings.toggleSharingKeyVisibility"]').click();
    assert.ok((await value.textContent()).startsWith('•'), 'key is masked again');
    return { row, apiKey };
  }
  const first = await addKey('Key 1');
  await first.row.locator('[data-action="modelSettings.copySharingKey"]').click();
  await owner.waitForFunction(async (expected) => (await navigator.clipboard.readText()) === expected, first.apiKey, { timeout: 5000 });
  async function connect(apiKey) {
    await consumer.bringToFront();
    const done = consumer.waitForResponse((res) => res.url().endsWith('/model_relay/remote') && res.request().method() === 'PUT', { timeout: 5000 });
    await consumer.locator('#claw-relay-origin').fill(sharing.origin);
    await consumer.locator('#claw-relay-remote-key').fill(apiKey);
    assert.equal((await done).status(), 200);
  }
  await connect(first.apiKey);
  async function select(name, format) {
    const added = consumer.locator('.settings-preset-card').filter({ hasText: name });
    if (format) {
      const available = consumer.locator('.settings-catalog-model').filter({ hasText: name });
      await available.getByText(format, { exact: true }).waitFor({ state: 'visible' });
      await available.click();
    }
    await added.click();
    await consumer.locator('.settings-preset-card.active').filter({ hasText: name }).waitFor();
  }
  async function callDefault() {
    const env = { ...process.env, AGENTDEV_DATA_DIR: consuming.dir, HTTP_PROXY: '', HTTPS_PROXY: '', http_proxy: '', https_proxy: '' };
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      import { resolveGlobalDefaultLLM } from './server/model-preset-resolver.js';
      const r = resolveGlobalDefaultLLM();
      const controller = new AbortController();
      const limit = setTimeout(() => controller.abort(), 4000);
      try {
        const reply = await r.llm.chat([{ role: 'user', content: 'hi' }], [], { signal: controller.signal });
        if (reply.content !== 'hello from the sharing host') throw new Error(JSON.stringify(reply));
      } finally { clearTimeout(limit); controller.abort(); }
    `], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child);
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    const [code] = await once(child, 'close');
    assert.equal(code, 0, output);
  }
  for (const [name, format] of [['A Chat', 'OpenAI Chat Completions'], ['B Responses', 'Codex Responses'], ['C Messages', 'Anthropic Messages']]) {
    await select(name, format);
    await callDefault();
  }
  // 多把 Key 各自独立：第二把可以单独改名；删除第一把只让第一把失效，第二把照常可用。
  await owner.bringToFront();
  const second = await addKey('Key 2');
  assert.notEqual(second.apiKey, first.apiKey);
  assert.equal((await catalog(second.apiKey)).status, 200);
  owner.once('dialog', (dialog) => dialog.accept('Laptop'));
  const renamed = owner.waitForResponse((res) => res.request().method() === 'PUT' && /\/model_relay\/keys\/[^/]+$/.test(res.url()));
  await second.row.locator('[data-action="modelSettings.renameSharingKey"]').click();
  assert.equal((await renamed).status(), 200);
  const laptop = rows.filter({ hasText: 'Laptop' });
  await laptop.waitFor();
  assert.equal(await rows.count(), 2);
  owner.once('dialog', (dialog) => dialog.accept());
  const removed = owner.waitForResponse((res) => res.request().method() === 'DELETE' && /\/model_relay\/keys\/[^/]+$/.test(res.url()));
  await first.row.locator('[data-action="modelSettings.deleteSharingKey"]').click();
  assert.equal((await removed).status(), 200);
  assert.equal(await laptop.count(), 1);
  assert.equal(await rows.count(), 1);
  assert.equal((await catalog(first.apiKey)).status, 401);
  assert.equal((await catalog(second.apiKey)).status, 200);
  await connect(second.apiKey);
  await select('A Chat');
  await callDefault();
  assert.deepEqual(received, [
    { key: 'Bearer fixture-upstream', model: 'chat-upstream' },
    { key: 'Bearer fixture-oauth', model: 'responses-upstream', store: false, hint: 'model=responses-upstream' },
    { key: 'fixture-upstream', model: 'messages-upstream' },
    { key: 'Bearer fixture-upstream', model: 'chat-upstream' },
  ]);
});
