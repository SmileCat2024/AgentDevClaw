/**
 * feature-assets.js 路由 — 插件 UI 面资产与声明下发（ADR-0045 P1 / ADR-0052 §7）
 *
 * 两个端点：
 *   - GET /protoclaw/feature-assets/<package>/<version>/<file>
 *     GET /protoclaw/feature-assets/workspaces/<agentId>/<package>/<version>/<file>
 *     版本化资产 URL（形态见 feature-assets.js 的 clientAssetUrlPath；导入链路
 *     解出的 client/ 面文件），immutable 缓存 + 防穿越（resolveClientAsset 对
 *     package / version / file 三段白名单校验 + realpath 核对）。
 *   - GET /api/feature-ui/declarations
 *     当前应下发的面板声明（素材 × 装配事实合成，见 plugin-ui.js）。
 *     前端 feature-ui-registry 消费。
 *
 * 第二个参数是测试隔离注入口（assetsRoot / catalogRoots / resolvers，语义同
 * feature-assets.js 与 plugin-ui.js 的同名参数）；生产调用不传，走真实用户目录。
 */

import { composePanelDeclarations } from '../feature-runtime/plugin-ui.js';
import { resolveClientAssetWithHeal, streamClientAsset } from '../feature-runtime/feature-assets.js';

export function setupFeatureAssetRoutes(app, { assetsRoot, catalogRoots, resolvers } = {}) {
  const notFound = (res) => res.status(404).json({ error: 'asset not found' });

  // Express 4 匿名通配：req.params[0] 捕获完整剩余路径（含嵌套 assets/…）。
  // 实测命名通配 *file 在 Express 4.21 不匹配（path-to-regexp 0.x 限制）。
  // :package 是包目录段形态（@scope/name → scope!name，由 clientAssetUrlPath 产出，
  // 无路径分隔符）。scopeAgentId 决定资产根：空 = 全局库存，否则为该空间的私有目录。
  const serveAsset = (scopeAgentId) => async (req, res) => {
    const filePath = await resolveClientAssetWithHeal({
      packageName: req.params.package,
      version: req.params.version,
      file: req.params[0],
      scopeAgentId,
    }, { assetsRoot, catalogRoots });
    if (!filePath) {
      notFound(res);
      return;
    }
    streamClientAsset(res, filePath);
  };

  // 空间私有形态必须先于全局形态注册：它的 URL 同时匹配全局模式（多出来的两段
  // 会被当成 包/版本），Express 按注册序取首个匹配。
  app.get('/protoclaw/feature-assets/workspaces/:agentId/:package/:version/*', async (req, res, next) => {
    // 空间段只接受简单目录名。不合规时交给全局形态继续匹配：名为 workspaces
    // 的全局包，其 URL 第一段后的版本号含 "."，进不了这里的空间段字符集。
    if (!/^[A-Za-z0-9_-]+$/.test(req.params.agentId)) {
      next();
      return;
    }
    await serveAsset(req.params.agentId)(req, res);
  });
  app.get('/protoclaw/feature-assets/:package/:version/*', serveAsset(''));

  app.get('/api/feature-ui/declarations', async (_req, res, next) => {
    try {
      const { declarations, warnings } = await composePanelDeclarations({ catalogRoots, resolvers, assetsRoot });
      res.json({ ok: true, declarations, warnings });
    } catch (error) {
      next(error);
    }
  });
}
