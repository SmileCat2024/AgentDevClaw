# Claw 模型共享

> 本文描述已实施的协议，包括原生中转与可选的图片托管。设计取舍见 [ADR-0076](../adr/0076-model-relay-media-hosting.md)。

「模型配置 → 远程Claw」既能连接另一台 Claw，也能把本机的模型共享给其他设备。模型共享和工作台使用同一个地址、端口，不创建 Agent 会话。只有共享本机模型（对外提供服务）需要预先开启工作台访问保护；仅连接远端 Claw 使用其模型不需要。

## 配置

1. 在共享端开启工作台访问保护并登录。在「远程Claw模型」卡进入「配置模型共享」，开启共享，添加 API Key（可以添加多把，每把单独命名、单独删除），再复制工作台地址和其中一把 Key。共享默认关闭；关闭工作台访问保护时，共享接口不可用。
2. 在使用端打开同一页（不需要开启本机访问保护，也不需要登录），填写共享端的工作台地址和 API Key，停止输入后自动连接并加载目录。工作台部署在反向代理子路径下时（如 `http://host/advclaw/`），地址连同前缀一起填写；结尾斜杠会被规整掉，同一地址带不带斜杠不算换主机。地址里已经含 `/model-api` 的（直接粘了接口地址）会被拒绝。从目录添加需要的模型（显示名沿用共享端的预设名，模型名沿用共享端的模型名，目录 ID 只用于寻址），再像普通模型预设一样使用。首版同时连接一台共享主机。
3. 删除某把 Key 后，它不能发起新的目录或模型请求，已开始的流可以正常结束，其余 Key 不受影响。使用端更新同一主机的 Key 即可，不需要重新添加模型。换主机不会改写旧预设的主机绑定。没有「重置 Key」：Key 泄露或换设备时，删除旧 Key 再添加新 Key。

每把 Key 适合只发给一台设备或一位使用者，这样停用某一台设备时不必让其他设备一起换 Key。

管理接口在 `/protoclaw/model_relay`，需要登录且同源：`GET` 返回 `sharing.enabled` 与 `sharing.keys`（每项 `id`、`name`、`key`；访问保护关闭时列表为空）；`PUT /sharing` 开关共享；`POST /keys` 添加一把，显示名默认为 `Key N`；`PUT /keys/:id` 改显示名；`DELETE /keys/:id` 删除。配置文件 `model-relay.json` 里旧版的单 Key（`sharing.apiKey`）读取时换算成列表里的一行，下一次写入落成列表形态。

持有共享 Key 能调用所有具备可解析连接的受支持本机预设（包括后来新增的），不能访问工作台管理接口；远程导入的预设不会再对外共享。共享端所用的上游密钥和地址不进入目录。跨不可信网络使用 HTTPS 的工作台地址。

## 调用

模型 API 基地址为工作台地址加 `/model-api/v1`（子路径部署时即 `https://host/advclaw/model-api/v1`），与工作台登录、旧的远程工作台连接协议独立。

- `GET /models`：`Authorization: Bearer <共享 Key>`。返回 `object: "list"` 和 `data`。每项有 `id`（寻址 ID）、`displayName`（共享端预设名）、`modelName`（共享端预设的模型名）、`protocol`；OpenAI 模型还有 `apiSurface`（`chat` 或 `responses`）。`responsesProfile: "codex"` 表示 Codex 原生 Responses 请求，不等同于通用 Responses。
- `POST /chat/completions`、`POST /responses`、`POST /messages`：按目录格式发送原生 JSON。寻址 ID 放在 `X-Claw-Model-Id` 请求头，头存在时只按 ID 匹配；没有该头时，`model` 可填目录 `id` 或共享端预设名。Anthropic Messages 也接受 `x-api-key`。其他路径不转发。服务端使用预设对应的上游地址和凭证，替换 `model`，正常响应按原格式返回，不转换流式事件。

请求体也接受标准 HTTP 的 `Content-Encoding: gzip`（Express 默认解压），解压后仍是同一份原生 JSON；使用端对远程 Claw 预设会自动 gzip 压缩请求体。共享端经反向代理暴露时，代理的请求体上限需按模型请求规模放开（如 nginx `client_max_body_size` 对齐服务端 `32mb` 上限）。
- 模型 ID 对应共享端的具名预设；增、删、改名 Key 都不会改变 ID。共享端删掉或重命名预设后，旧 ID 不会回退到默认模型。凭证失效、格式不匹配和连接失败显式报错；中转端不重发模型请求。

维护入口：`server/routes/model-relay.js`（管理、目录、调用），`server/model-preset-resolver.js`（预设连接权威），`public/src/modules/model-settings.js`（配置页）。

## 图片托管（可选，ADR-0076）

媒体托管是模型共享的可选传输能力：带图请求可以不把整张图片 base64 塞进每次请求体，而由使用端在调用前确认并补传图片，共享端按共享 Key 隔离保存，首版在转发上游前把托管引用还原为原生内联图片再发送。

- **共享端**：在「配置模型共享」里显式开启「图片托管」（`sharing.mediaHosting`，默认关闭）。开启后 `GET /models` 响应顶层带 `mediaHosting: { "version": 1 }`；关闭时不声明。管理接口 `PUT /protoclaw/model_relay/sharing` 接受 `enabled` 与/或 `mediaHosting` 布尔值。
- **使用端**：在每个远程 Claw 模型预设上单独勾选「图片托管」（预设字段 `remoteMedia`，默认关闭）；未启用的预设沿用原调用链。已启用但对端未声明能力、关闭托管或版本不兼容时，媒体准备阶段明确报错，不静默退回内联 base64，也不发送正式模型请求。没有本地图片的请求不产生任何媒体调用。

### 引用格式与还原

托管引用是框架可表达的普通 HTTP(S) 地址：`<模型 API 基地址>/media/<sha256>`，例如 `https://host/advclaw/model-api/v1/media/<64 位小写十六进制>`。使用端只把它写进本次请求副本的原生图片字段（Anthropic Messages 的 image `source.url`、OpenAI Chat 的 `image_url.url`、Responses 的 `input_image`），不改写会话消息。

共享端只在开启图片托管、且对应原生图片字段里出现带 `/model-api/v1/media/` 路径且哈希格式完整的引用时识别它；普通外部 URL 原样透传。共享端不向引用地址发 HTTP 请求、不提供匿名读取、不把共享 Key 放进 URL，也不在文本字段做全局替换。引用缺失（包括对象属于其他 Key 分区——对当前分区同样是缺失）、格式非法或本次还原后总大小超限时，在转发上游前拒绝。

### 媒体接口

所有接口挂在 `/model-api/v1/media`，用共享 Key 鉴权（`Authorization: Bearer <Key>` 或 Anthropic 风格的 `x-api-key`），并必须带请求头 `X-Claw-Media-Version: 1`。分区只由已鉴权的 Key 身份决定，不能由客户端指定；改名不改变分区，删除 Key 时回收其全部分区数据。对象哈希是内容身份，不授予访问权：不同 Key 即使知道相同哈希也不能查询或读取对方副本。

| 接口 | 请求 | 响应 |
|---|---|---|
| `POST /media/query` | JSON `{ hashes: [...] }`（最多 512 个） | `{ version: 1, present: [...] }` |
| `POST /media/uploads` | JSON `{ hash, size, mediaType }` | 对象已存在：`{ version, complete: true, object }`；否则 `{ version, uploadId, chunkSize, chunks }` |
| `PUT /media/uploads/:uploadId/chunks/:index` | 二进制分片（`application/octet-stream`，按索引顺序发送，长度必须精确等于分片应有长度；同索引可幂等重发） | `{ version, ok: true }` |
| `POST /media/uploads/:uploadId/finish` | JSON `{ hash }` | `{ version, object: { hash, size, mediaType } }` |
| `DELETE /media/uploads/:uploadId` | — | `{ version, ok: true }` |

共享端在 `finish` 时合并分片、自行计算内容哈希，核对声明哈希、总大小并按文件头校验图片类型（`image/png`、`image/jpeg`、`image/gif`、`image/webp`、`image/bmp`），通过后才原子发布为不可变对象。同一分区并发补传同一内容会收敛为一个对象；未完成的临时上传不会命中查询。

错误统一为 `{ error: { code, message } }`：

- 媒体接口：`media_hosting_disabled`（403）、`media_version_unsupported`（400）、`sharing_disabled`（403）、`invalid_api_key`（401）、`invalid_media_hashes`、`invalid_media_hash`、`invalid_media_type`、`invalid_media_size`（413）、`storage_quota_exceeded`（413）、`invalid_upload_id`（400）、`upload_not_found`（404）、`invalid_chunk_index`、`invalid_chunk_size`、`hash_mismatch`、`content_mismatch`、`size_mismatch`、`media_type_mismatch`、`incomplete_upload`（409）、`invalid_request_body`（400，畸形 JSON 或请求体不合法）、`payload_too_large`（413，分片或查询体超过上限）。
- 正式模型请求的转发前还原：`invalid_media_reference`（400）、`media_unavailable`（409）、`media_expansion_limit`（413）；这些请求不会到达上游。媒体托管不新增正式模型请求的自动重发。

### 限额与清理（首版常数）

| 项目 | 值 |
|---|---|
| 分片大小 | 1 MiB |
| 单个对象上限 | 20 MiB |
| 每把 Key 分区存储上限 | 512 MiB |
| 单次请求还原后的图片总字节数（按引用出现次数累计） | 32 MiB |
| 对象保留期 | 7 天（读取还原成功会续期） |
| 未完成上传保留期 | 1 小时 |
| 单次批量查询哈希数 | 512 |

过期对象与中断上传在查询/上传时惰性回收。共享端对象位于数据根 `model-relay-media/<Key id>/`，不承担原件保管职责，也不作为公网图床。

维护入口：`server/routes/model-relay.js`（管理、目录、调用、媒体路由）、`server/shared/model-relay-media.js`（协议常量与引用格式）、`server/model-relay-media-store.js`（分区存储与清理）、`server/model-relay-media-restore.js`（上游转发前还原）、`server/model-relay-media-adapter.js`（使用端远程模型适配器）。

## 连接排障：自签证书的 HTTPS

共享端以**自签证书**提供 HTTPS 时（包括 Claw 同端口 HTTPS 自动生成的自签证书，位于共享端数据根 `tls/`），使用端拉取目录会失败。使用端拉目录与调用模型都走 Node 默认 `fetch`，会严格校验证书，自签证书不在信任根里会直接抛 TLS 错误；使用端 `fetchCatalog` 把底层异常统一收敛成 `502 remote_unreachable`（"Could not load models from the remote Claw"），界面只显示这条 message，无法与 Key 错误、共享未开、网络不通区分。

判别方法：在出问题的使用端机器上请求 `<工作台地址>/model-api/v1/models`（`Authorization: Bearer <共享 Key>`）。`curl -k` 返回 200、不带 `-k` 报证书错误（Node `fetch` 报 `DEPTH_ZERO_SELF_SIGNED_CERT` 一类），即命中本情形。

按场景选一种：

- **共享端同时开放 HTTP 时，使用端直接填 HTTP 地址**：`CLAW_HTTPS_ENABLED=1` 时同一端口同时接受 HTTP 与 HTTPS（[ADR-0068](../adr/0068-same-port-http-https-listener.md)），反向代理部署同样可以转发明文入口。地址填 `http://…` 即可连通；代价是流量明文，仅限可信网络临时使用。
- **使用端临时放宽证书校验**：在使用端数据根 `.env` 写 `NODE_TLS_REJECT_UNAUTHORIZED=0` 后完全退出重启。这是 Node 内置环境变量，Claw 代码不读取；对该进程及其派生的 agent runtime 的**所有**出站 HTTPS 生效，不只远程 Claw，且失去对端身份校验。只适合临时过渡。
- **共享端换受信任 CA 证书（长期做法）**：使用端无需改代码，删掉上面的临时变量后默认信任根即可连通。

更换工作台地址（换 http/https scheme 或换域名）会让已添加的远程模型预设失效：预设绑定添加时的 `remoteOrigin`（`server/model-preset-resolver.js`），需在新地址的目录下重新添加。排查记录见 [远程 Claw 模型加载失败：共享端自签 HTTPS 证书](../investigations/2026-12-25-remote-claw-self-signed-https.md)。
