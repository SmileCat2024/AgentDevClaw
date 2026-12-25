/**
 * file-picker.js：本地文件选择的两条路径。
 *
 *   浏览器路径：input 必须先挂进 document 再同步调用 showPicker()（不可用时
 *               回落 click()），选择后清理节点并返回 File；取消返回 null。
 *   桌面壳路径：经 __TAURI_INTERNALS__.invoke 调 pick_local_file /
 *               read_local_file（原生对话框 + 一次性 token），页面不碰 input；
 *               旧壳没有该命令时回落浏览器路径。
 */

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { pickLocalFile } from '../public/src/modules/file-picker.js';

const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
const originalDocumentDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'document');

function makeInput({ withShowPicker = true } = {}) {
  const listeners = new Map();
  const input = {
    type: '',
    accept: '',
    files: null,
    style: {},
    appended: false,
    removed: false,
    events: [],
    showPickerCalls: 0,
    clickCalls: 0,
    addEventListener(type, fn) { listeners.set(type, fn); },
    remove() { this.removed = true; this.appended = false; },
    click() { this.clickCalls += 1; this.events.push('click'); },
    emit(type) { listeners.get(type)?.(); },
  };
  if (withShowPicker) {
    input.showPicker = function () { this.showPickerCalls += 1; this.events.push('showPicker'); };
  }
  return input;
}

function installDom({ tauri, withShowPicker = true } = {}) {
  const created = [];
  const fakeWindow = {};
  if (tauri) fakeWindow.__TAURI_INTERNALS__ = tauri;
  const fakeDocument = {
    createElement() {
      const input = makeInput({ withShowPicker });
      created.push(input);
      return input;
    },
    body: {
      appendChild(el) {
        el.appended = true;
        el.removed = false;
        el.events.push('append');
        return el;
      },
    },
  };
  globalThis.window = fakeWindow;
  globalThis.document = fakeDocument;
  return { created };
}

function makeFile(name = 'pkg.tgz', bytes = [1, 2, 3]) {
  return new File([new Uint8Array(bytes)], name, { type: 'application/gzip' });
}

function restoreGlobal(name, descriptor) {
  if (descriptor) Object.defineProperty(globalThis, name, descriptor);
  else delete globalThis[name];
}

afterEach(() => {
  restoreGlobal('window', originalWindowDescriptor);
  restoreGlobal('document', originalDocumentDescriptor);
});

describe('pickLocalFile 浏览器路径', () => {
  it('input 先挂进 document 再同步调用 showPicker，选择后清理并返回 File', async () => {
    const { created } = installDom();
    const promise = pickLocalFile({ accept: '.tgz' });

    // 同步段：调用栈内就完成挂载与 showPicker（保住用户激活）
    assert.equal(created.length, 1);
    const input = created[0];
    assert.equal(input.type, 'file');
    assert.equal(input.accept, '.tgz');
    assert.equal(input.appended, true, 'input 必须在 showPicker 之前挂进 document');
    assert.deepEqual(input.events, ['append', 'showPicker']);
    assert.equal(input.clickCalls, 0);

    const file = makeFile();
    input.files = [file];
    input.emit('change');
    assert.equal(await promise, file);
    assert.equal(input.removed, true, '选择完成后清理临时 input');
  });

  it('内核没有 showPicker 时回落 click()；cancel 清理并返回 null', async () => {
    const { created } = installDom({ withShowPicker: false });
    const promise = pickLocalFile({ accept: '.tgz' });
    const input = created[0];
    assert.equal(input.appended, true);
    assert.deepEqual(input.events, ['append', 'click'], '无 showPicker 时挂载后调用 click()');
    input.emit('cancel');
    assert.equal(await promise, null);
    assert.equal(input.removed, true);
  });

  it('重复点击时收掉上一次遗留的临时 input', async () => {
    const { created } = installDom();
    const first = pickLocalFile({ accept: '.tgz' });
    const firstInput = created[0];
    const second = pickLocalFile({ accept: '.tgz' });
    assert.equal(firstInput.removed, true, '旧的临时 input 被移除');
    assert.equal(created[1].appended, true);

    created[1].files = [makeFile()];
    created[1].emit('change');
    await second;
    // 第一个调用的 input 已被收掉（节点不再在页面上），但它的监听仍可收到取消事件
    firstInput.emit('cancel');
    assert.equal(await first, null);
  });
});

describe('pickLocalFile 桌面壳路径', () => {
  it('经 pick_local_file / read_local_file 拿文件，不创建页面 input', async () => {
    const calls = [];
    const bytes = new Uint8Array([9, 8, 7]);
    const { created } = installDom({
      tauri: {
        invoke: async (cmd, args) => {
          calls.push([cmd, args]);
          if (cmd === 'pick_local_file') return { token: 'tok-1', name: 'plugin.tgz', size: 3 };
          if (cmd === 'read_local_file') return bytes.buffer;
          throw new Error(`unexpected command ${cmd}`);
        },
      },
    });

    const file = await pickLocalFile({ accept: '.TGZ, .zip' });
    assert.equal(created.length, 0, '桌面壳路径不创建页面 input');
    assert.deepEqual(calls[0], ['pick_local_file', { extensions: ['tgz', 'zip'] }]);
    assert.deepEqual(calls[1], ['read_local_file', { token: 'tok-1' }]);
    assert.ok(file instanceof File);
    assert.equal(file.name, 'plugin.tgz');
    assert.equal(file.size, 3);
  });

  it('postMessage 回落通道把字节作为 JSON 数组返回时同样构造出正确的 File', async () => {
    const { created } = installDom({
      tauri: {
        invoke: async (cmd) => {
          if (cmd === 'pick_local_file') return { token: 'tok-json', name: 'fallback.tgz', size: 3 };
          if (cmd === 'read_local_file') return [1, 2, 3];
          throw new Error(`unexpected command ${cmd}`);
        },
      },
    });
    const file = await pickLocalFile({ accept: '.tgz' });
    assert.equal(created.length, 0);
    assert.ok(file instanceof File);
    assert.equal(file.name, 'fallback.tgz');
    assert.equal(file.size, 3);
    assert.deepEqual([...new Uint8Array(await file.arrayBuffer())], [1, 2, 3]);
  });

  it('用户取消返回 null，不再读文件也不创建 input', async () => {
    const calls = [];
    const { created } = installDom({
      tauri: {
        invoke: async (cmd, args) => {
          calls.push([cmd, args]);
          if (cmd === 'pick_local_file') return null;
          throw new Error(`unexpected command ${cmd}`);
        },
      },
    });
    assert.equal(await pickLocalFile({ accept: '.tgz' }), null);
    assert.equal(calls.length, 1);
    assert.equal(created.length, 0);
  });

  it('旧版桌面壳没有该命令时回落页面 input 路径', async () => {
    const { created } = installDom({
      tauri: {
        invoke: async () => { throw new Error('command pick_local_file not allowed by ACL'); },
      },
    });
    const promise = pickLocalFile({ accept: '.tgz' });
    // 等 invoke 的拒绝结算后回落创建 input
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(created.length, 1);
    const input = created[0];
    assert.equal(input.appended, true);
    assert.equal(input.showPickerCalls, 1);

    const file = makeFile('fallback.tgz');
    input.files = [file];
    input.emit('change');
    assert.equal(await promise, file);
  });
});
