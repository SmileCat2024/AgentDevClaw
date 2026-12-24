import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CoreLifecycle } from '@agentdevjs/core';
import type { CallStartContext, Context, HookDeclarations } from '@agentdevjs/core';

export class FileReferenceFeature {
  name = 'file-reference';
  source = fileURLToPath(import.meta.url).replace(/\\/g, '/');
  description = '把用户引用的本机文件和文件夹注入当前消息，只提供路径链接，不读取文件或列出目录内容。';

  static hooks: HookDeclarations = {
    injectFileReferences: { lifecycle: CoreLifecycle.CallStart, kind: 'observe' },
  };

  injectFileReferences(ctx: CallStartContext): void {
    this.onTurnMetadata(ctx.metadata?.[this.name], ctx);
  }

  // 排队输入在运行中的 call 内由框架按 feature 名派发；与 CallStart 共用同一产物。
  onTurnMetadata(raw: unknown, { context, agent }: { context: Context; agent?: unknown }): void {
    if (!Array.isArray(raw)) return;
    const references: { path: string; kind?: 'directory' }[] = [];
    const seen = new Set<string>();
    for (const value of raw) {
      const filePath = value?.path;
      if (typeof filePath !== 'string' || filePath.includes('\0') || !path.isAbsolute(filePath)) continue;
      // 只指向本机文件；与文件面板一样不接受 UNC 或设备路径。
      const normalized = process.platform === 'win32' ? filePath.replace(/\\/g, '/') : filePath;
      const directory = value.kind === 'directory';
      if (normalized.startsWith('//') || (!directory && normalized.endsWith('/'))) continue;
      if (process.platform === 'win32' && !/^[A-Za-z]:\//.test(normalized)) continue;
      const refPath = directory && !/^(?:[A-Za-z]:\/|\/)$/.test(normalized) ? normalized.replace(/\/+$/, '') : normalized;
      if (seen.has(refPath)) continue;
      seen.add(refPath);
      references.push(directory ? { path: refPath, kind: 'directory' } : { path: refPath });
    }
    if (!references.length) return;
    const callIndex = (agent as { _callIndex?: number } | undefined)?._callIndex ?? 0;
    context.addSystemMessage([
      '[文件引用] 用户在本条消息中引用了以下本机路径：',
      ...references.map(ref => `- ${ref.kind === 'directory' ? '文件夹：' : '文件：'}<${pathToFileURL(ref.path).href}>`),
    ].join('\n'), callIndex, this.name, { kind: 'file-reference', references });
  }
}
