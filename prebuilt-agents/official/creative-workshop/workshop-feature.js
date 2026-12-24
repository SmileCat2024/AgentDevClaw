import { persistImageSnapshot, withImages } from '@agentdevjs/core';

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

const project = { type:'string', description:'创作目录内一级工程文件夹名' };
const video = [
  ['create','新建标准工程。编辑 src/Root.tsx 的 Video 和 composition，素材放 public，随后安装依赖。',{ project }],
  ['install','用工坊自带的 Node 和 npm 安装工程声明的依赖，返回任务 ID；不需要用户确认，也不要改用命令行安装。扩展依赖只加在本工程。',{ project }],
  ['preview','改稿后将工程的 Main 合成送到右侧预览。src/Root.tsx 需导出静态 composition；面板打开时才构建，不代表画面已通过检查。',{ project }],
  ['still','提交指定帧 PNG，默认 Main 第 0 帧。完成后用 read_image 检查实际文件。',{ project, composition:string, frame:integer },['project']],
  ['render','提交独立 MP4 渲染，默认 Main。返回任务 ID，不代表已完成。',{ project, composition:string },['project']],
  ['status','查询本对话视频任务，只有 completed 的 output 才是已核实的输出。'],
  ['cancel','按任务 ID 请求停止本对话的单项任务，随后核对状态。',{ id:string }],
];

// imagesDir：宿主的图片库目录。photo_preview 产出的预览图先入这里再引用，界面才
// 取得到（docs/protocols/image-attachments.md）；装配时缺失直接报错，不留到调用预览时才暴露。
export function workshopFeature({ serverOrigin, sessionId, imagesDir }, token = process.env.PROTOCLAW_INTERNAL_TOKEN) {
  if (!imagesDir) throw new Error('workshopFeature 缺少 imagesDir（图片库目录）');
  function tool(prefix, [op, description, properties = {}, required = Object.keys(properties)]) {
    return { name: prefix + '_' + op, description, parameters: { type: 'object', properties, required, additionalProperties: false },
      async execute(input = {}) {
        if (!sessionId || !token) return { error: '需要工坊运行中的对话' };
        let body;
        try {
          const response = await fetch(new URL('/protoclaw/creative_workshop/engine', serverOrigin), {
            method: 'POST', redirect: 'error', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ sessionId, engine: prefix, op, input }),
          });
          body = await response.json();
        } catch (e) { return { error: `${e.message}；这次调用的结果未知，请先核实当前状态，再决定是否重试。` }; }
        // The workshop's own verdict arrives as a reason: the outcome is known
        // (nothing was done, or it says what was), so no word about retrying.
        if (!body.ok) return { error: body.error || '工坊没有说明原因' };
        const result = body.result;
        if (prefix !== 'photo' || op !== 'preview') return result;
        // 预览图先入图片库再引用：消息里的 path 必须落在受管目录，模型读盘与界面
        // 显示才取得到同一张图。引用临时文件则界面取不到，临时目录清理后历史
        // 轮次也会丢图（docs/protocols/image-attachments.md）。
        try {
          if (!['image/png', 'image/jpeg'].includes(result.mime)) throw new Error('预览格式不支持');
          const snapshot = persistImageSnapshot({ storageDir: imagesDir, data: Buffer.from(result.data, 'base64'), mediaType: result.mime });
          return withImages(result.source, [{ path: snapshot.path, mediaType: result.mime, source: 'PhotoCraft' }]);
        } catch (e) { return { error: `${e.message}；文档上的操作已经完成，只是预览图没能带回对话，可以用 photo_preview 重新取图。` }; }
      },
    };
  }
  return { name: 'workshop-engines', source: import.meta.url, getTools: () => [
    ...photo.map(row => tool('photo', row)), ...video.map(row => tool('remotion', row)),
    tool('workshop',['settings','读取全工坊共享的引擎设置。values 是已保存的值，留空即用工坊托管的；engines 写明 PhotoCraft 和渲染浏览器是否已就绪，没就绪的用 workshop_prepare 装。不代表已连接。']),
    tool('workshop',['prepare','装上工坊缺的引擎，是缺引擎时的标准做法：engine 填 photo（PhotoCraft 程序，约 216 MB）或 browser（Remotion 渲染浏览器，约 300 MB）。会等到装完才返回，可能要一两分钟；装进工坊的托管位置，装完不需要配置，直接重试刚才的工具。失败时错误里会说原因和退路。',{ engine:{ type:'string', enum:['photo','browser'] } }]),
    tool('workshop',['configure','只在用户要用自己安装的 PhotoCraft 或浏览器时使用；工坊托管的已就绪时保持留空。工具提示设置里的某个路径已失效时，把那一项清空即可。用 workshop_settings 返回的 revision 局部更新所有项目共享的引擎设置。路径填绝对路径，端口填字符串，tokenFile 只填凭证文件路径，空串恢复继承。告知用户具体变更；只对新连接和任务生效。',{
      revision:string, patch:{type:'object',properties:{cli:string,port:string,tokenFile:string,browser:string,cache:string},additionalProperties:false},
    }]),
  ] };
}
