/**
 * speech-config-cache.js — 「语音识别模型配置」缓存的 owner 模块。
 * ESM（P2 消费方批次 7）：命名导出 + 受控桥。
 *
 * 物理状态是模块私有（`speechModelConfig` / `speechPresets`）：原
 * window.ClawFW._speechModelConfig / _speechPresets 两个袋键已撤除，
 * 外部只能经命名导出读写，不做任何镜像。
 *
 * 设置面板、预设编辑与语音录制共用本模块的配置缓存：
 *
 * - 所有写入必须经 setClawSpeechModelConfig / setClawSpeechPresets；
 * - 三份重复的懒加载收敛为 ensureClawSpeechModelConfig：缓存完整
 *   （baseUrl + apiKey）直接返回，否则 fetch 写入后返回。
 *
 * 契约测试：test/speech-config-cache.test.js
 */

// 唯一真相源（模块私有）：未写入前分别为 null（getter 归一行为与旧袋键一致，
// null / undefined 都读成 null），presets 非数组一律归一为 []。
let speechModelConfig = null;
let speechPresets = null;

function getClawSpeechModelConfig() {
  return speechModelConfig ?? null;
}

function setClawSpeechModelConfig(config) {
  speechModelConfig = config ?? null;
  return speechModelConfig;
}

function getClawSpeechPresets() {
  return Array.isArray(speechPresets) ? speechPresets : [];
}

function setClawSpeechPresets(presets) {
  const list = Array.isArray(presets) ? presets : [];
  speechPresets = list;
  return list;
}

// 懒加载：缓存完整（baseUrl + apiKey）直接返回；否则 fetch 配置端点，
// 无条件写入响应中的 speechModel 并返回（完整性判断留给调用方），
// fetch 失败静默返回 null（调用方据此提示未配置）。
async function ensureClawSpeechModelConfig() {
  const cached = getClawSpeechModelConfig();
  if (cached && cached.baseUrl && cached.apiKey) {
    return cached;
  }
  try {
    const resp = await fetch('/protoclaw/speech_model_config');
    const data = await resp.json();
    return setClawSpeechModelConfig(data?.speechModel);
  } catch (e) {
    return null;
  }
}

export {
  getClawSpeechModelConfig,
  setClawSpeechModelConfig,
  getClawSpeechPresets,
  setClawSpeechPresets,
  ensureClawSpeechModelConfig,
};

// —— 桥接期兼容面（kernel-state 访问器桥）——
// 只有 ensureClawSpeechModelConfig 仍有 window 调用方：voice-input.js 在录音开始时取配置。
// 改为具名 import 后可注销该桥键。
const bridgeApi = { ensureClawSpeechModelConfig };
window.KernelState.defineKey('speech-config-cache', 'ensureClawSpeechModelConfig', ensureClawSpeechModelConfig);
window.KernelState.claim('speech-config-cache', {
  get: (key) => bridgeApi[key],
  set: (key, value) => { bridgeApi[key] = value; },
});
