/**
 * file-picker.js — 本机文件选择（浏览器与桌面壳统一入口）
 *
 * 背景：页面自建的 `<input type="file">` 文件选择器由 WebView2 自己弹。在部分
 * Windows 机器上它打不开且没有任何报错——宿主进程以管理员身份运行时 WebView2
 * 的文件选择器起不来（WebView2Feedback #802 / #3096），另外未挂进 document 的
 * 动态 input 在 WebView2 下也可能被吞。桌面壳因此改为让壳进程弹自己的系统文件
 * 对话框，再把选好的文件内容交回页面：
 *   - pick_local_file({ extensions }) → { token, name, size } | null（取消）
 *   - read_local_file({ token }) → 文件字节（ArrayBuffer，token 一次性）
 * 命令见 desktop/src/local_file_picker.rs。
 *
 * 浏览器没有 __TAURI_INTERNALS__，沿页面 <input type="file"> 路径：input 先挂
 * 进 document 再同步调用 showPicker()（不可用时回落 click()），选择后回调文件。
 *
 * 消费方：feature-store.js（商店 / 插件管理器 tgz 导入）、fw-config-panel.js
 * （工作空间 Feature 导入）、debug-summary-upload.js（Feature 仓库上传）。
 * 测试：test/frontend-file-picker.test.js
 */

/** 从 accept 值提取扩展名列表（'.tgz,.zip' → ['tgz','zip']），供壳文件对话框过滤器使用。 */
function acceptExtensions(accept) {
  return String(accept || '')
    .split(',')
    .map((part) => part.trim().replace(/^\./, '').toLowerCase())
    .filter((ext) => /^[a-z0-9]+$/.test(ext));
}

// 上一次点击遗留的临时 input（取消选择且内核不支持 cancel 事件时不会自动移除）。
// 每次打开先收掉旧的，保证页面上至多有一个。
let activeInput = null;

function pickViaInput(accept) {
  if (activeInput) {
    activeInput.remove();
    activeInput = null;
  }
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    if (accept) input.accept = accept;
    // 放在可视区外而不是 display:none：部分 WebView2 对完全隐藏的 file input
    // 的点击处理不一致（见文件头注释）。
    input.style.position = 'fixed';
    input.style.left = '-9999px';
    input.style.top = '-9999px';
    input.style.width = '1px';
    input.style.height = '1px';
    input.style.opacity = '0';

    const dispose = () => {
      if (activeInput === input) activeInput = null;
      input.remove();
    };
    input.addEventListener('change', () => {
      const file = input.files?.[0] || null;
      dispose();
      resolve(file);
    });
    input.addEventListener('cancel', () => {
      dispose();
      resolve(null);
    });

    activeInput = input;
    document.body.appendChild(input);
    try {
      if (typeof input.showPicker === 'function') input.showPicker();
      else input.click();
    } catch {
      // showPicker 被拒绝（缺少用户激活 / 跨源等）：退到 click()，两者都无效时
      // 与用户取消一样无结果。
      input.click();
    }
  });
}

async function pickViaDesktopShell(internals, accept) {
  let picked;
  try {
    picked = await internals.invoke('pick_local_file', { extensions: acceptExtensions(accept) });
  } catch {
    // 旧版桌面壳没有该命令（或 ACL 拒绝）：回落页面 input 路径。
    return pickViaInput(accept);
  }
  if (!picked || typeof picked.token !== 'string') return null; // 用户取消
  const raw = await internals.invoke('read_local_file', { token: picked.token });
  // raw 响应形状取决于 IPC 通道：custom protocol 成功时是 ArrayBuffer；
  // WebView2 下 custom protocol 不可用回落 postMessage 时，Channel 对小文件
  // 发 ArrayBuffer、对大文件发 JSON 数组（Vec<u8> 序列化）。都接受。
  let bytes;
  if (raw instanceof ArrayBuffer) bytes = raw;
  else if (ArrayBuffer.isView(raw)) bytes = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
  else if (Array.isArray(raw)) bytes = new Uint8Array(raw);
  else throw new Error('unexpected read_local_file response');
  return new File([bytes], String(picked.name || 'selected'), {
    type: 'application/gzip',
    lastModified: Date.now(),
  });
}

/**
 * 选择单个本地文件；解析为选中的 File，用户取消时为 null。
 *
 * 同步启动：浏览器路径的 showPicker()/click() 在调用栈内立即执行，保住点击
 * 手势的用户激活（`async` 函数首段 await 之前的内容同步运行，调用方直接调用
 * 即可，不需要也不会先等一个异步步骤）。
 */
export async function pickLocalFile({ accept = '' } = {}) {
  const internals = window.__TAURI_INTERNALS__;
  if (internals && typeof internals.invoke === 'function') {
    return pickViaDesktopShell(internals, accept);
  }
  return pickViaInput(accept);
}
