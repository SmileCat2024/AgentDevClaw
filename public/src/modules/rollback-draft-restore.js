/**
 * rollback-draft-restore.js — 从被回退消息的记录捕获完整草稿（ESM）。
 *
 * 回退预填归页面（ADR-0035 2026-11-26 修订）：宿主只做状态回退与落盘，页面
 * 自己把被回退那轮的输入放回 composer。本模块负责「记录 → 草稿」这一步并逐项
 * 过有效性闸门；写回 composer 由 persistent-input 的 restoreDraftToComposer
 * 完成，与发送失败恢复（recoverSubmission）是同一实现。
 *
 * 数据来源都是记录里的结构化事实，不从正文猜命令：
 *   - 正文：msg.content。发送时 preparePrompts 把 pill 短名拼进了正文，还原
 *     pill 后由 ClawSlash.stripActivatedPrefixes 按激活集合剥掉这段前缀；
 *   - 技能 pill：紧邻 user 行的系统行 tag（collectUserRowChips，框架写入的
 *     skill-activation）。按技能名查当前命令清单——清单是动态的，feature 卸载
 *     或装配变化后技能可能已不存在，查不到即不还原、报缺失；
 *   - 图片：msg.images 的库路径。库内容寻址、只增不删，同主机上引用永久有效，
 *     因此不重传；文件在当前主机取不到（跨主机 / 已被清理）时按缩略图同一
 *     地址预取一次判定，失败 → 报缺失。draft.images 只放通过判定的库引用
 *     （path / mediaType / source），转成图片桶条目由 persistent-input 的
 *     restoreRollbackDraft 在写回时完成；
 *   - 会话 / 主题 / 文件引用：同一批 tag，按形状放回各自选择器（与发送失败
 *     恢复同口径，不做存在性查询）。
 *
 * 返回 { draft, dropped }：draft 与 recoverSubmission 的 draft 同形；dropped
 * 是给人看的缺失说明，调用方以一条 toast 呈现，不静默。
 *
 * 本模块不静态依赖 persistent-input：rollback-dialog-runtime 经 chat-renderer
 * 进入聊天渲染图，而 persistent-input 带模块级计时器与 composer 宿主面，渲染
 * 路径不需要它——写回由调用方在回退被接受后按需装载。
 */
import { getCurrentLanguage } from './i18n-environment-state.js';
import { ClawSlash } from './slash-menu.js';
import { libraryImageUrl, resolveImageAssetUrl } from './image-asset-url.js';

/** 浏览器侧「这张图在当前主机取得到吗」：按缩略图同一地址请求一次。 */
function defaultProbeImage(url) {
  return new Promise(resolve => {
    if (typeof Image !== 'function') { resolve(false); return; }
    const img = new Image();
    img.onload = () => resolve(true);
    img.onerror = () => resolve(false);
    img.src = url;
  });
}

let _probeImage = defaultProbeImage;

/** 测试缝：替换图片可达性判定（Node 测试环境没有 Image）。 */
export const __testRollbackDraft = {
  set probeImage(fn) { _probeImage = typeof fn === 'function' ? fn : defaultProbeImage; },
};

/**
 * 捕获被回退消息的草稿。`chips` 由调用方在对话框打开时从 currentMessages
 * 读出（此时消息尚未被截断）；`probeImage` 供测试注入，生产走浏览器预取。
 */
export async function captureRollbackDraft({ msg, chips, probeImage = _probeImage }) {
  const rowChips = chips || { skillActivations: [], sessionReferences: [], topicReferences: [], fileReferences: [] };
  const dropped = [];

  const { prompts, missing } = ClawSlash.resolveRestorablePrompts(rowChips.skillActivations);
  for (const name of missing) dropped.push({ kind: 'skill', name });

  const content = typeof msg?.content === 'string' ? msg.content : '';
  const value = ClawSlash.stripActivatedPrefixes(content, rowChips.skillActivations);

  const images = [];
  const imageRefs = Array.isArray(msg?.images) ? msg.images : [];
  for (let i = 0; i < imageRefs.length; i += 1) {
    const ref = imageRefs[i];
    const path = typeof ref?.path === 'string' ? ref.path : '';
    if (!path) continue;
    const reachable = await probeImage(resolveImageAssetUrl(libraryImageUrl(path)));
    if (reachable) {
      images.push({ path, mediaType: ref.mediaType || 'image/png', source: ref.source || '' });
    } else {
      // 库内文件名是内容哈希、上传图的 source 恒为 'upload'，两者都认不出是
      // 哪张；按被回退消息里的序号指认。
      dropped.push({ kind: 'image', index: i + 1 });
    }
  }

  return {
    draft: {
      value,
      images,
      sessionRefs: rowChips.sessionReferences.slice(),
      topicRefs: rowChips.topicReferences.slice(),
      fileRefs: rowChips.fileReferences.slice(),
      prompts,
    },
    dropped,
  };
}

/** 缺失说明文案（一行一项）：技能已不在当前命令清单 / 图片在当前主机取不到。 */
export function describeDropped(dropped, isZh = getCurrentLanguage() === 'zh') {
  return (Array.isArray(dropped) ? dropped : []).map(item => {
    if (item?.kind === 'skill') return isZh ? `技能 /${item.name} 已不可用，未还原` : `Skill /${item.name} is no longer available; not restored`;
    if (item?.kind === 'image') return isZh ? `第 ${item.index} 张图片在当前主机取不到，未还原` : `Image #${item.index} is unavailable on this host; not restored`;
    return null;
  }).filter(Boolean);
}
