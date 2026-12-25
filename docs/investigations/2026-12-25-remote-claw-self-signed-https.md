# 远程 Claw 模型加载失败：共享端自签 HTTPS 证书

日期：2026-12-25

状态：已定位；临时处置在用（使用端改用 HTTP 地址），未改代码。

## 现象

另一台设备在「模型配置 → 远程Claw」填入共享端工作台地址与共享 Key 后，目录与模型列表加载不出来，界面无具体原因提示。

## 实测（2026-12-25）

对象：共享端 `https://8.140.21.74/advclaw/`（nginx 反代子路径部署，HTTPS 为自签证书，SAN 含该 IP，有效期 2026-12-10 至 2036-12-07）。共享 Key 在下面步骤中均已携带，不在此记录。

| 检查 | 结果 |
|---|---|
| `curl -k` 请求 `/advclaw/model-api/v1/models` | 200，返回 5 个模型目录，声明 `mediaHosting: { version: 1 }` |
| 同一请求 `curl` 不带 `-k`（校验证书） | TLS 失败（`SEC_E_UNTRUSTED_ROOT`） |
| Node 原生 `fetch` 同一请求（与使用端 `fetchCatalog` 同路径） | `TypeError: fetch failed`，cause `DEPTH_ZERO_SELF_SIGNED_CERT` |
| Node `fetch` 加 `NODE_EXTRA_CA_CERTS=<该自签证书>` | 200，列出 5 个模型 |
| Node `fetch` 加 `NODE_TLS_REJECT_UNAUTHORIZED=0` | 200，列出 5 个模型 |
| `POST /advclaw/model-api/v1/messages`，`X-Claw-Model-Id` 指向 GLM-5.3 Flash | 200，模型正常响应 |
| `http://8.140.21.74/advclaw/model-api/v1/models`（80 端口） | 200，同一份目录 |
| `https://8.140.21.74/advclaw`（无尾斜杠） | 301 → `/advclaw/`；地址规整后拼接出的接口路径直接命中，无需跟跳转 |

结论：共享端共享开关、Key、上游模型和地址写法都正常；问题只在使用端对自签证书的默认校验。

## 根因

使用端 Claw 的目录拉取（`server/routes/model-relay.js` 的 `fetchCatalog`）与模型调用走 Node 全局 `fetch`，默认按信任根校验证书。共享端是自签证书，校验抛异常；`connect()` 将其统一转成 `502 remote_unreachable`，message 固定为 `Could not load models from the remote Claw`；前端 `model-settings.js` 只展示这条 message，不展示底层 TLS 错误。因此界面上无法与 Key 错误、共享未开、网络不通区分。

Claw 代码不读取 `NODE_TLS_REJECT_UNAUTHORIZED`；设置它只是 Node 运行时开关，经数据根 `.env`（`scripts/env-file.js` 的 `loadClawEnv`，真实环境变量优先）或进程环境传入，对使用端 server 及其派生的 agent runtime 的全部出站 HTTPS 生效。

## 临时处置（在用）

共享端同时开放 HTTP（80 端口同样转发 `/advclaw/`），使用端把「远端工作台地址」改成 `http://8.140.21.74/advclaw/` 即可加载目录。

换 scheme 等于换 origin：远程模型预设保存了添加时的 `remoteOrigin`，解析时要求与当前保存的连接 origin 一致（`server/model-preset-resolver.js`），所以已添加的远程模型需在新地址下重新从目录添加。

备选（本次未采用）：

- 使用端数据根 `.env` 写 `NODE_TLS_REJECT_UNAUTHORIZED=0` 后完全退出重启。代价是该机器所有出站 HTTPS 都不校验证书。
- 使用端用 `NODE_EXTRA_CA_CERTS` 指向共享端自签证书，只放开这一张证书。

## 后续（共享端启用正式证书后）

- **代码零改动**：使用端默认信任根即可连通，无需任何配置或代码改动。
- 使用端操作：删掉临时变量（若有）；把地址改回 HTTPS 地址并由目录重新添加模型。若正式证书仍签给原 IP，地址可以不变。
- 可选改进（未做）：`connect()` 失败时把底层原因（TLS 证书错误、超时、不可达）透出到错误文案，避免下次再靠手工排查。

## 相关代码与文档

- 目录与调用路由：`server/routes/model-relay.js`（`fetchCatalog` / `connect` / `pipeModel`）
- 地址规整：`server/shared/model-relay-config.js`（`normalizeRemoteModelOrigin`）
- 预设解析：`server/model-preset-resolver.js`（`remoteOrigin` 校验）
- 前端错误展示：`public/src/modules/model-settings.js`（`relayRequest` / `relayError`）
- 环境变量加载：`scripts/env-file.js`、`desktop/src/main.rs`
- 同端口 HTTP/HTTPS 与自签证书：`server/boot/https-config.js`、[ADR-0068](../adr/0068-same-port-http-https-listener.md)
- 协议：`docs/protocols/model-relay.md`
