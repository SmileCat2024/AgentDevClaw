# Remote Claw Embedded Connector

> **Status: retired from the product host (2026-12-09).** 手机扫码连接本机 Claw 的
> 旧中继已停用：`server.js` 不再导入、启动或重启连接器，历史 `remote-claw.json`
> 的 `enabled: true` 与 `REMOTE_CLAW_*` 环境变量都不再唤得醒它；`/protoclaw/remote_claw/*`
> 六条历史控制面端点只回 `410 remote_claw_retired`，不读不写配置、不向中继出站。
> 连接器核心 `server/remote-claw/embedded-connector.js` 与用户既有配置一律原处
> 保留，不迁移、不删除。下文是它当初的设计，作为保留代码的说明书；**Enable
> 一节记载的环境变量激活方式已不再生效**，不要再按它配置。

Remote Claw connector can run inside AgentDevClaw itself. This is the default lightweight deployment mode: no extra local process is required, and the connector starts only when relay environment variables are present.

## What It Does

- Registers this AgentDevClaw instance as a relay workspace.
- Reads local agents and prebuilt sessions.
- Upserts session metadata to the relay.
- Reads session transcript snapshots without mutating session files.
- Skips unchanged transcript files using `mtime + size + messageCount` fingerprints.
- Prevents overlapping heartbeat, catalog, and command loops.
- Reconciles the complete session catalog, including deleted local sessions.
- Appends new message events to relay streams.
- Pulls pending Android commands.
- Executes `message.send` through the existing ViewerWorker `/queue-input` path.
- Executes `runtime.interrupt` through the existing ViewerWorker interrupt path.

## Enable（历史记录，已停用）

It used to start on these variables. Two properties are why停用 must cover both entry
points — the connector would keep a 5s catalog loop alive even when the catalog digest
never changed, and env activation bypassed the config file entirely:

```powershell
$env:REMOTE_CLAW_RELAY_URL="http://127.0.0.1:8080"
$env:REMOTE_CLAW_CONNECTOR_TOKEN="rcd_connector_token"
$env:REMOTE_CLAW_WORKSPACE_NAME="Home PC"
npm start
```

Optional intervals:

```powershell
$env:REMOTE_CLAW_HEARTBEAT_MS="15000"
$env:REMOTE_CLAW_SNAPSHOT_MS="5000"
$env:REMOTE_CLAW_COMMAND_MS="2000"
```

These values are wake-up intervals, not permission to rescan every transcript. Each loop is single-flight. The connector compares a catalog digest first and only reads a transcript when its file metadata or message count changes. An empty complete snapshot is authoritative and removes stale relay sessions.

## Boundary

The embedded connector is intentionally separate from IM channels. It does not use carrier, line, portal, or selectedChannel concepts. It uses workspace/session/event/command.

It is also separate from session persistence. It never writes session files directly; all writes happen through existing Agent runtime autosave and ViewerWorker input APIs.

远程对话（`server/remote-connections/`：连接、目录聚合、代理转发）与模型共享
（`server/routes/model-relay.js`）是另外两条链路，不受本次停用影响。

## When To Use A Standalone Connector

Use a standalone connector later only when you need hard process isolation, system service installation, auto-update independent of AgentDevClaw, or connection to a remote AgentDevClaw over LAN. The embedded connector is simpler and should be the first production path.
