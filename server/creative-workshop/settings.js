import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { agentLayerPath } from '../shared/feature-config-layers.js';

const names = { cli:'CLAW_PHOTOCRAFT_CLI', port:'CLAW_PHOTOCRAFT_PORT', tokenFile:'CLAW_PHOTOCRAFT_TOKEN_FILE', browser:'CLAW_REMOTION_BROWSER', cache:'CLAW_REMOTION_NPM_CACHE' };
const key = 'workshop-engines';
const record = x => x && typeof x === 'object' && !Array.isArray(x);
// Names a person recognises, for the messages the settings page shows.
const labels = { cli:'PhotoCraft 命令行程序', port:'桌面控制端口', tokenFile:'桌面凭证文件路径', browser:'Remotion 渲染浏览器', cache:'npm 缓存目录' };
export function workshopSettings(file = agentLayerPath('creative-workshop'), env = process.env) {
  function read() {
    let layer;
    try { layer = JSON.parse(readFileSync(file,'utf8')); }
    catch (e) { if (e.code !== 'ENOENT') throw e; layer = {}; }
    if (!record(layer) || (key in layer && !record(layer[key]))) throw new Error('Invalid workshop configuration');
    const { revision = 'initial', previous, change } = layer[key] || {};
    // A field that is no longer a setting (the download permission was) must not linger in the stored values.
    const values = Object.fromEntries(Object.entries(layer[key]?.values || {}).filter(([field]) => Object.hasOwn(names, field)));
    const inherited = {}, effective = {};
    for (const [field, variable] of Object.entries(names)) {
      inherited[field] = env[variable] ?? '';
      effective[field] = values[field] ?? inherited[field];
    }
    return { layer, previous, view:{ revision, values, inherited, effective, change, canUndo: !!previous } };
  }
  async function update({ revision, patch, undo } = {}, actor) {
    const { previous, view } = read();
    if (view.revision !== revision) throw new Error('设置已变化，请重新读取');
    if (undo ? !previous : !record(patch)) throw new Error('没有可应用的设置');
    const values = undo ? previous : { ...view.values };
    for (const [field, value] of Object.entries(undo ? {} : patch)) {
      if (!Object.hasOwn(names,field) || typeof value !== 'string') throw new Error('Unknown setting or invalid value');
      if (!value) { delete values[field]; continue; }
      if (field === 'port') {
        if (!/^[1-9]\d{0,4}$/.test(value) || Number(value)>65535) throw new Error('端口应为 1–65535');
      } else {
        if (!isAbsolute(value)) throw new Error(`「${labels[field]}」要填完整的绝对路径`);
        const info = await stat(value).catch(error => {
          // A plain "ENOENT ... stat 'D:	mp'" says nothing a person can act on.
          if (error.code === 'ENOENT') throw new Error(`「${labels[field]}」在这个位置找不到，请检查路径是否写对`);
          throw error;
        });
        if (!(field === 'cache' ? info.isDirectory() : info.isFile()))
          throw new Error(`「${labels[field]}」应该填${field === 'cache' ? '文件夹' : '文件'}的路径`);
      }
      values[field] = value;
    }
    const fields = Object.keys(names).filter(k => values[k] !== view.values[k]);
    // Validate before the synchronous compare/merge/replace. A broken layer must never become {} on write.
    const live = read();
    if (live.view.revision !== revision) throw new Error('设置已变化，请重新读取');
    if (!fields.length) return view;
    const change = { actor, at:Date.now(), fields, undo:!!undo };
    live.layer[key] = { ...live.layer[key], values, revision:randomUUID(), change, previous:undo ? undefined : view.values };
    mkdirSync(dirname(file),{recursive:true});
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temp,JSON.stringify(live.layer,null,2),{flag:'wx',mode:0o600});
      renameSync(temp,file);
    } catch (error) {
      if (error.code !== 'EEXIST') {
        try { unlinkSync(temp); } catch (cleanup) { if (cleanup.code !== 'ENOENT') error.cause = cleanup; }
      }
      throw error;
    }
    return read().view;
  }
  function environment() {
    const result = { LOCALAPPDATA:env.LOCALAPPDATA, ProgramFiles:env.ProgramFiles };
    for (const [field,value] of Object.entries(read().view.effective)) result[names[field]] = value;
    return result;
  }
  return { get:()=>read().view, update, environment };
}
