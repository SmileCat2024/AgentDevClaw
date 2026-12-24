/**
 * 创意工坊项目（ADR-0070 Q20 / P1.2a）：命名归属的存储与最小服务面。
 *
 * 工坊项目是会话组织的一层：对话可以直接归工作空间，也可以归用户显式创建的
 * 项目。项目只需命名——不绑定目录、不从路径推断归属、不生成默认项目
 * （ADR-0070 Q20）。可选的 defaultDirectory 只给新会话提供默认值，不改变
 * 既有会话的执行目录，也不授予引擎读写权限。
 *
 * 存储独立：工坊的项目只属于工坊，落在本工作空间自己的数据区
 * `workspaces/creative-workshop/projects.json`，与编程小助手的 PH 项目表
 * （`workspaces/programming-helper/projects.json`）分属两套，互不读认。
 *
 * 写入沿用仓库既有约定（参照 server/routes/ph-projects.js）：进程内读-改-写
 * 串行，落盘先写唯一临时文件、再单次 rename 覆盖正式表。串行只保证本服务
 * 进程（项目表的唯一写方）；rename 只让读者看到完整旧表或完整新表，不构成
 * 跨进程读-改-写的互斥。文件存在但损坏（解析失败 / 结构不合法 / schema
 * 版本不支持 / 记录非法 / ID 重复）一律显式报错，绝不当空表返回——否则
 * 下一次写入会用空表覆盖掉真实数据。
 */

import path from 'path';
import crypto from 'crypto';
import { promises as fs } from 'fs';

import { PREBUILT_WORKSPACES_ROOT } from '../shared/constants.js';
import { ensureDir } from '../shared/fs-helpers.js';
import { cleanSessionText } from '../shared/string-helpers.js';
import { readSessionRecordById } from '../shared/session-access.js';

const CREATIVE_WORKSHOP_AGENT_ID = 'creative-workshop';
const PROJECTS_SCHEMA_VERSION = 1;

/**
 * 工坊项目 ID 的生成规则与校验唯一权威：随机 12 位 hex 前缀 cwp_。
 * 与 PH 项目的 prj_ 前缀刻意区分，避免两套项目表互相误认。
 */
export const CREATIVE_WORKSHOP_PROJECT_ID_PATTERN = /^cwp_[0-9a-f]{12}$/;

export function isValidCreativeWorkshopProjectId(projectId) {
  return typeof projectId === 'string' && CREATIVE_WORKSHOP_PROJECT_ID_PATTERN.test(projectId);
}

export function getCreativeWorkshopProjectStorePath() {
  return path.join(PREBUILT_WORKSPACES_ROOT, CREATIVE_WORKSHOP_AGENT_ID, 'projects.json');
}

// ── Record normalization ─────────────────────────────────────────────────────

/**
 * 单条项目记录的结构校验与归一。未知字段原样保留（前向兼容：后续票据新增
 * 字段不被本轮读写在落盘时洗掉）。结构不合法返回 null——由调用方决定按整表
 * 损坏处理，绝不在读取时静默丢弃记录。
 */
function normalizeCreativeWorkshopProjectRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = cleanSessionText(raw.id);
  const name = cleanSessionText(raw.name);
  if (!isValidCreativeWorkshopProjectId(id)) return null;
  if (!name) return null;
  if (Object.hasOwn(raw, 'defaultDirectory') && !isAbsoluteDirectoryPath(raw.defaultDirectory)) return null;
  return {
    ...raw,
    id,
    name,
    createdAt: cleanSessionText(raw.createdAt) || null,
    updatedAt: cleanSessionText(raw.updatedAt) || null,
  };
}

function corruptStoreError(detail) {
  const error = new Error(
    `Creative workshop project store is corrupted at ${getCreativeWorkshopProjectStorePath()}: ${detail}`,
  );
  error.statusCode = 500;
  return error;
}

// ── Store read / write ───────────────────────────────────────────────────────

/**
 * 读取项目表。缺文件 = 尚无项目，返回空集合且不落盘；文件存在但损坏抛 500，
 * 绝不静默当空集合返回（否则下一次写入会用空表覆盖真实数据）。
 */
export async function readCreativeWorkshopProjectStore() {
  const storePath = getCreativeWorkshopProjectStorePath();
  let raw;
  try {
    raw = JSON.parse(await fs.readFile(storePath, 'utf8'));
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      return { schemaVersion: PROJECTS_SCHEMA_VERSION, projects: [] };
    }
    throw corruptStoreError(error.message);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw corruptStoreError('root is not an object');
  }
  if (raw.schemaVersion !== PROJECTS_SCHEMA_VERSION) {
    throw corruptStoreError(`unsupported schemaVersion ${JSON.stringify(raw.schemaVersion)}`);
  }
  if (!Array.isArray(raw.projects)) {
    throw corruptStoreError('projects is not an array');
  }
  const seen = new Set();
  const projects = raw.projects.map((record) => {
    const normalized = normalizeCreativeWorkshopProjectRecord(record);
    if (!normalized) throw corruptStoreError(`invalid project record: ${JSON.stringify(record)}`);
    if (seen.has(normalized.id)) throw corruptStoreError(`duplicate project id: ${normalized.id}`);
    seen.add(normalized.id);
    return normalized;
  });
  // 未知顶层字段原样带回（与记录级前向兼容同理）：读 → 改 → 写不得洗掉
  // 后续版本写进来的表级字段。
  return { ...raw, schemaVersion: PROJECTS_SCHEMA_VERSION, projects };
}

// 进程内串行锁：创建是读-改-写，同一进程内的并发创建不会互相吞记录。
// 这个保证只覆盖本服务进程（项目表的唯一写方）；不声称跨进程读改写一致性。
const _storeWriteLock = { chain: Promise.resolve() };

async function withStoreWriteLock(fn) {
  const prev = _storeWriteLock.chain;
  let release;
  const next = new Promise((resolve) => { release = resolve; });
  _storeWriteLock.chain = next;
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

/**
 * 落盘：临时文件写好后单次原子替换（rename）。
 *
 * 失败语义只有一条：任何一步（建目录 / 写临时文件 / 替换）失败，只清理本次
 * 的临时文件，把原错误原样抛给调用方。正式表的删除不在任何恢复路径上——
 * 先删后写会在第二次失败时把全部项目一起丢掉。
 */
async function writeCreativeWorkshopProjectStore(store) {
  const storePath = getCreativeWorkshopProjectStorePath();
  const tmpPath = `${storePath}.${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await ensureDir(path.dirname(storePath));
    await fs.writeFile(tmpPath, JSON.stringify(store, null, 2), 'utf8');
    await fs.rename(tmpPath, storePath);
  } catch (error) {
    await fs.unlink(tmpPath).catch(() => null);
    throw error;
  }
}

function generateCreativeWorkshopProjectId(existingIds) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const candidate = `cwp_${crypto.randomBytes(6).toString('hex')}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  const error = new Error('Failed to generate a unique creative workshop project id');
  error.statusCode = 500;
  throw error;
}

// ── Store operations ─────────────────────────────────────────────────────────

export async function listCreativeWorkshopProjects() {
  const store = await readCreativeWorkshopProjectStore();
  return store.projects;
}

/**
 * 新建工坊项目：只需要名称。不创建会话、不分配目录、不启动模型。
 * 同名项目按 ID 区分，不做唯一性约束（项目身份是稳定 ID，名称只是呈现）。
 */
export async function createCreativeWorkshopProject({ name } = {}) {
  const trimmedName = cleanSessionText(name);
  if (!trimmedName) {
    const error = new Error('name is required');
    error.statusCode = 400;
    throw error;
  }
  return withStoreWriteLock(async () => {
    const store = await readCreativeWorkshopProjectStore();
    const id = generateCreativeWorkshopProjectId(new Set(store.projects.map((item) => item.id)));
    const timestamp = new Date().toISOString();
    const project = {
      id,
      name: trimmedName,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    store.projects.push(project);
    await writeCreativeWorkshopProjectStore(store);
    return project;
  });
}

/**
 * 按稳定 ID 查询。非法 ID 格式 400；表损坏 500；未知 ID 404。
 * 供后续票据（对话归属工坊项目）解析归属使用。
 */
export async function getCreativeWorkshopProject(projectId) {
  return findProject(await listCreativeWorkshopProjects(), projectId);
}

function findProject(projects, projectId) {
  if (!isValidCreativeWorkshopProjectId(projectId)) {
    const error = new Error(`Invalid projectId: ${projectId}`);
    error.statusCode = 400;
    throw error;
  }
  const project = projects.find((item) => item.id === projectId) || null;
  if (!project) {
    const error = new Error(`Unknown creative workshop project: ${projectId}`);
    error.statusCode = 404;
    throw error;
  }
  return project;
}

function isAbsoluteDirectoryPath(value) {
  return typeof value === 'string' && path.isAbsolute(value) && !value.includes('\0');
}

// null 明确撤销覆盖。遗漏字段、无效路径均不能清掉既有设置。
export async function setCreativeWorkshopProjectDirectory(projectId, defaultDirectory) {
  return withStoreWriteLock(async () => {
    const store = await readCreativeWorkshopProjectStore();
    const project = findProject(store.projects, projectId);
    if (defaultDirectory === null) {
      delete project.defaultDirectory;
    } else {
      const directory = cleanSessionText(defaultDirectory);
      if (!isAbsoluteDirectoryPath(directory) || !(await fs.stat(directory).catch(() => null))?.isDirectory()) {
        throw Object.assign(new Error('请选择存在且可访问的绝对目录。'), { statusCode: 400 });
      }
      project.defaultDirectory = directory;
    }
    project.updatedAt = new Date().toISOString();
    await writeCreativeWorkshopProjectStore(store);
    return project;
  });
}

// ── Routes ───────────────────────────────────────────────────────────────────

/**
 * @param {import('express').Express} app
 * @param {typeof import('express').json} express
 */
export function setupCreativeWorkshopProjectRoutes(app, express) {
  app.get('/protoclaw/creative_workshop/projects', async (_req, res, next) => {
    try {
      res.json({ ok: true, projects: await listCreativeWorkshopProjects() });
    } catch (error) {
      next(error);
    }
  });

  app.get('/protoclaw/creative_workshop/project', async (req, res, next) => {
    try {
      const projectId = typeof req.query?.projectId === 'string' ? req.query.projectId.trim() : '';
      if (!projectId) {
        const error = new Error('projectId is required');
        error.statusCode = 400;
        throw error;
      }
      res.json({ ok: true, project: await getCreativeWorkshopProject(projectId) });
    } catch (error) {
      next(error);
    }
  });

  app.post('/protoclaw/creative_workshop/project_directory', express.json(), async (req, res, next) => {
    try {
      const project = await setCreativeWorkshopProjectDirectory(req.body?.projectId, req.body?.defaultDirectory);
      res.json({ ok: true, project });
    } catch (error) {
      next(error);
    }
  });

  app.post('/protoclaw/creative_workshop/project_create', express.json(), async (req, res, next) => {
    try {
      const project = await createCreativeWorkshopProject({ name: req.body?.name });
      res.json({ ok: true, project });
    } catch (error) {
      next(error);
    }
  });
}

/**
 * 工坊会话的文件面板显示哪个目录：会话自己的执行目录（openDirectory）。
 * 工坊里目录是项目的属性、对话共用它，而会话的执行目录在创建时就已经是
 * 所属项目的目录（项目没有自己的目录则是「默认」的）；引擎记账读的也是这
 * 一个字段。这里不另走「项目 → defaultDirectory」的解析：项目的目录只给新
 * 会话提供默认值，不改变既有会话的目录，两条路一旦分叉，面板和账本会对同
 * 一个对话给出不同的目录。返回形态与 workspace-files 的 resolveRoot 一致。
 */
export async function resolveCreativeWorkshopSessionRoot(agentId, sessionId) {
  if (agentId !== CREATIVE_WORKSHOP_AGENT_ID) return { error: 'unsupported_workspace' };
  if (!sessionId) return { error: 'agentId_and_sessionId_required' };
  const record = readSessionRecordById(agentId, sessionId);
  if (!record || record.archived) return { error: 'session_not_found' };
  const root = cleanSessionText(record.openDirectory);
  if (!root) return { error: 'workspace_unavailable' };
  try {
    const stat = await fs.stat(root);
    if (!stat.isDirectory()) return { error: 'workspace_unavailable' };
    return { root: await fs.realpath(root) };
  } catch {
    return { error: 'workspace_unavailable' };
  }
}
