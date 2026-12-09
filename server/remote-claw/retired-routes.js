// server/remote-claw/retired-routes.js
//
// 「手机扫码连接本机 Claw」（旧 Remote Claw 中继 connector）的 HTTP 控制面已停用。
//
// 连接器核心（embedded-connector.js）与用户既有的 remote-claw.json 一律保留在
// 原处，不迁移、不删除；但产品宿主不再装配它：历史 enabled 配置和 REMOTE_CLAW_*
// 环境变量都不再启动连接、不再枚举会话目录、不再联系中继。没有连接器在跑，这
// 些端点也就失去了「配置 / 诊断 / 控制连接器」的语义，因此它们只回答一件事：
// 该能力已停用。
//
// 兼容答复的边界（这些路径必须保持零副作用）：不读也不写 remote-claw.json，
// 不向中继出站，不触发任何会话扫描，不注册 body parser。调用方据稳定 code 判定，
// 不解析提示文案。

/** 停用答复的稳定 code，前端/脚本按它识别，不匹配文案。 */
export const REMOTE_CLAW_RETIRED_CODE = 'remote_claw_retired';

/** 历史控制面路径与方法，一条不落地保留寻址，method 不匹配时 Express 自然回 404。 */
const RETIRED_ENDPOINTS = Object.freeze([
  ['get', '/protoclaw/remote_claw/config'],
  ['get', '/protoclaw/remote_claw/devices'],
  ['post', '/protoclaw/remote_claw/connect'],
  ['post', '/protoclaw/remote_claw/pairing'],
  ['post', '/protoclaw/remote_claw/disconnect'],
  ['delete', '/protoclaw/remote_claw/registration'],
]);

export function mountRetiredRemoteClawRoutes(app) {
  const respond = (_req, res) => res.status(410).json({
    ok: false,
    code: REMOTE_CLAW_RETIRED_CODE,
    error: 'Phone pairing over the Remote Claw relay is retired on this Claw. '
      + 'The saved connector configuration is left untouched.',
  });
  for (const [method, pathname] of RETIRED_ENDPOINTS) app[method](pathname, respond);
}

export { RETIRED_ENDPOINTS };
