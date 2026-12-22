# Claw 模型共享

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
