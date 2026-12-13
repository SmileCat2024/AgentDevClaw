import { withImages } from '@agentdevjs/core';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const string = { type: 'string' }, integer = { type: 'integer', minimum: 0 };
const name = { type: 'string', description: '创作目录内的文件名（含扩展名）' };
const photo = [
  ['new', '新建分层 .pcraft 并持续保存；宽高用像素。', { name, width: integer, height: integer }],
  ['open', '打开 .pcraft，默认另存工作稿。仅用户明确要求写回原文件才传 inPlace=true。', { name, inPlace: { type: 'boolean' } }, ['name']],
  ['inspect', '检查当前文档、图层及选区，在依赖当前图层的修改前调用。'],
  ['commands', '按关键词查询可用编辑命令和参数。', { search: string }],
  ['edit', '执行一条编辑命令，例如 layer.new.layer；params 必须是对象。结果未知先检查，勿重放。', { id: string, params: { type: 'object', additionalProperties: true } }],
  ['place', '无头文档置入素材，path 为授权目录内相对路径。', { path: string }],
  ['preview', '检查当前画面；无头返回文档，桌面返回窗口。'],
  ['export', '无头文档导出到新 .png，不覆盖同名文件。', { name }],
  ['save_as', '冲突或保存失败时将当前内存修改另存新 .pcraft。', { name }],
  ['desktop_status', '仅在用户要求桌面协作时查看活动文档和序号。'],
  ['desktop', '明确核对用户指定的桌面文档序号和名称后连接；修改在桌面中，由用户保存。', { index: integer, name: string }],
  ['view', '在桌面打开已保存版本供查看，无头编辑状态保留。'],
  ['handoff', '将已保存的工作稿交给用户在桌面编辑；用户保存交还后用 photo_open 重新读取。'],
  ['close', '释放当前引擎或断开桥接，不关闭用户窗口。'],
];

export function workshopFeature({ serverOrigin, sessionId }, token = process.env.PROTOCLAW_INTERNAL_TOKEN) {
  function tool(prefix, [op, description, properties = {}, required = Object.keys(properties)]) {
    return { name: prefix + '_' + op, description, parameters: { type: 'object', properties, required, additionalProperties: false },
      async execute(input = {}) {
        try {
          if (!sessionId || !token) throw new Error('需要工坊运行中的对话');
          const response = await fetch(new URL('/protoclaw/creative_workshop/engine', serverOrigin), {
            method: 'POST', redirect: 'error', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ sessionId, engine: prefix, op, input }),
          });
          const { ok, result, error } = await response.json();
          if (!response.ok || !ok) return { error: error || `HTTP ${response.status}` };
          if (prefix !== 'photo' || op !== 'preview') return result;
          if (!['image/png', 'image/jpeg'].includes(result.mime)) throw new Error('预览格式不支持');
          const path = join(await mkdtemp(join(tmpdir(), 'cw-preview-')), result.mime === 'image/png' ? 'preview.png' : 'preview.jpg');
          await writeFile(path, Buffer.from(result.data, 'base64'));
          return withImages(result.source, [{ path, mediaType: result.mime, source: 'PhotoCraft' }]);
        } catch (e) { return { error: `${e.message}；请核实状态，不自动重试写入。` }; }
      },
    };
  }
  return { name: 'workshop-engines', getTools: () => photo.map(row => tool('photo', row)) };
}
