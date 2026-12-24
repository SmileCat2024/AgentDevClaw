# ADR-0075：Feature 运行时环境不调用包管理器

日期：2026-12-21

状态：Accepted

## 问题

桌面版安装包的应用本体自带完整 `node_modules`（框架四包及全部传递依赖），但用户装配的仓库插件仍走一条运行时安装链路：`provisioner` 为每个依赖组合生成 `runtime-envs/<agentId>/<hash>/package.json`，在运行时子进程里同步调用 npm 安装 `@agentdevjs/core`、`@agentdevjs/llm`、`@agentdevjs/viewer`（及若干插件 tgz）。

这条链路造成两个后果：

- **插件其实不依赖安装。** 用户插件自己的 `dependencies` 只有宿主包（如 `@agentdevjs/core`），第三方库已在构建期打进 tgz 或声明为 devDependencies。环境里 `npm install` 带回来的上百个 registry 包（openai、undici、zod、diff、glob 等，解出 83MB）全部是环境内重新安装框架包产生的传递依赖，与宿主 `node_modules` 里的同一批包重复。
- **应用一升级，首次新建对话就超时。** 环境 hash 曾把 framework 来源与 vendor tgz 的 sha256 计入，桌面版升级后 hash 变化，环境必须现场重建。重建发生在对话运行时子进程挂载用户 Feature 时，被算进创建就绪的 10 秒等待窗口（`RUNTIME_READY_WAIT_MS`），超时后会话回滚；用户重试会再拉一个子进程，对同一环境目录并发 `npm install`（无互斥、先删 `node_modules` 再装），互相干扰进一步拖长首装时间。同批还暴露出回滚逻辑用 `processGroupKey` 误判共享进程、未杀冷启动孤儿进程的缺陷。

## 决策

### D1. 插件运行时依赖只能是两类

1. 宿主携带的 `@agentdevjs/*` 包（宿主 `node_modules/@agentdevjs` 里的那一份）；
2. 插件包内自带的依赖（构建期 bundle，或用 `bundledDependencies` 随 tgz 携带于 `package/node_modules/` 下）。

`dependencies`、`optionalDependencies`、`peerDependencies` 中出现其他包，或宿主/包内版本不满足声明范围，在环境制备阶段直接拒绝并给出改法；运行期不再有任何安装步骤能补上它们，不让问题推迟到挂载时以 `ERR_MODULE_NOT_FOUND` 暴露。实现见 `server/feature-runtime/feature-dependencies.js`。

### D2. 环境制备是纯本地文件操作

- 插件 tgz 用纯 Node 解包库（`server/shared/tgz-archive.js`）解到 `node_modules/<package>/`；解包前校验 `archiveDigest`、包名版本与装配声明一致。
- 宿主 `node_modules/@agentdevjs` 下的全部包以目录链接（Windows junction）暴露进环境 `node_modules/@agentdevjs/`。Node 默认跟随链接到真实路径，插件 `import '@agentdevjs/core'` 与宿主加载的是同一模块实例，不存在两份框架包。
- 装配计划里包名与宿主同名 `@agentdevjs/*` 的条目直接链接宿主那一份，版本必须一致；不从仓库 tgz 另解一份。
- 不许把宿主包或其传递依赖打进插件 tgz（宿主包会破坏单例与模块实例同一性）。

### D3. hash 只由插件包自身决定，宿主升级不重建

`computeRuntimeDependencyHash` 只纳入布局版本与插件条目（包名、版本、`archiveDigest`）。环境链接指向宿主路径，宿主版本升级后仍解析到新版那一份，不需要重建环境。

兼容性不在 hash 里表达，而是显式校验：`runtime-lock.json` 记录每个插件由宿主满足的依赖声明（`hostDependencies`），复用环境与落位后都对照当前宿主版本逐个检查，不满足即明确报错（插件包名、声明范围、宿主版本），不做降级或回退。

### D4. 并发与损坏收敛

环境先在兄弟临时目录完整构建（插件解包、宿主链接、`package.json`、`agent-source`、`runtime-lock.json`），再整体重命名落位。并发进程构建同一 hash 时，后到者发现目标已就位且可复用即丢弃自己的临时目录；失败方清理临时目录。复用前校验环境结构：lock 版本与 hash 匹配、每个插件包文件在位、`node_modules/@agentdevjs` 链接集合与真实目标都与当前宿主一致，任一不满足即重建。

旧版 npm 环境的 lock 结构（schemaVersion 1）不做兼容读取；其 hash 已变化，目录自然废弃。

### D5. 安装错误分类与打包产物同步清理

准备环境不再联网或调用包管理器，`classifyInstallError` 与商店前端文案移除 `npm_unavailable`、`network` 两个分类。`pack:desktop` 不再生成仅服务于旧 hash 计算的 `vendor/manifest.json`。pinned npm（`runtime/npm/`）仍然分发，但只服务于创作工坊安装 Remotion 引擎（`server/creative-workshop/remotion.js` 需要它）；Feature 运行时环境不引用它。

## 影响与取舍

- 第三方依赖不能“靠环境安装”了：插件作者需要把私有依赖打进 tgz（构建期 bundle 或 bundledDependencies）。插件对宿主包的使用不受影响，`@agentdevjs/*` 的版本约束在制备阶段显式校验。
- 宿主 `@agentdevjs/*` 包不能并行装配其他版本：计划要求的版本与宿主不一致时直接报错。
- 用户数据目录里旧 hash 的 `runtime-envs/` 目录不再被读取，不再被自动清理，可安全手动删除。
- 创建对话的启动链回到毫秒级的本地解包/复用路径。
- 同批修复：`rollbackCreatedSession` 改用显式标记 `joinedExistingSharedProcess` 区分共享进程 join 与冷启动（此前用 `processGroupKey` 判定，冷启动记录也带该字段，导致超时回滚不杀残留进程），冷启动超时必杀进程并等待退出。
