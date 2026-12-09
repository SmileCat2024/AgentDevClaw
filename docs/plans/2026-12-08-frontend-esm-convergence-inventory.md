# 前端 ESM 收敛执行清单（74b34690 快照）

本文件是 [前端 ESM 收敛计划](2026-11-18-frontend-esm-convergence-remaining.md) 的配套清单，由静态扫描自动生成，对应提交 `74b34690`。
计划书里关于桥键、调用关系、循环和测试替身的逐项名单都在这里；测试与门禁的基线数字是另外测的，写在计划书的「现状」一表里。清单是某一时刻的快照：每一步动手前先按计划书「度量方法」一节重新核对，以代码为准。

口径：桥键指经 `KernelState.defineKey` 注册的名字；一处引用指生产代码里对该名字的一次读取、写入或调用（`window.键` 与不带 `window.` 的裸写法都算）；零引用指 `public/` 下没有任何生产代码引用。

> 更正（2026-12-09）：生成这份清单时，分析工具的内联事件通道没有数到任何引用（正则的反向引用写错，已修复并配了回归测试）。内联事件属性（`onclick="fn()"`）里的函数名在事件触发时从 `window` 上取，属于引用。受影响的结论有三处：
>
> - 第 2 节里的 `onSidebarPinPointerDown`（`sidebar-pin-color`）和 `onPhSessionDragStart`（`session-list-render`）实际被内联事件属性使用，不属于零引用，不删注册。
> - `sidebar-pin-color` 不在「全部键都零引用的域」里，它的 `claim` 调用不能删。
> - 按修正后的口径，零引用是 239 个而不是 241 个。
>
> 其余键只是少记了这一条消费通道，归类不变。全前端经内联事件使用桥键的只有 3 个键，第三个是 `renderCurrentMainView`（调度界面的普通脚本里 3 处）。

## 1. 现有的静态 import 循环（6 个，34 个文件）

编号 C1–C6 按文件数从多到少，下文沿用。

- **C1（18 个文件）**：`modules/agent-data-loader.js`、`modules/agent-loader-host.js`、`modules/agent-snapshot-loader-host.js`、`modules/assembly-actions.js`、`modules/assembly-data.js`、`modules/auto-title.js`、`modules/debug-summary-upload.js`、`modules/feature-config.js`、`modules/fw-config-panel.js`、`modules/project-data.js`、`modules/runtime-status-loader-host.js`、`modules/runtime-switch-host.js`、`modules/session-data-loader-host.js`、`modules/session-ui.js`、`modules/sidebar-operations.js`、`modules/template-engine.js`、`modules/workspace-blocks.js`、`modules/workspace-surface-host.js`
- **C2（8 个文件）**：`modules/ctx-menu-items.js`、`modules/feature-store.js`、`modules/ph-project-actions.js`、`modules/ph-session-list.js`、`modules/ph-session-move.js`、`modules/ph-settings.js`、`modules/session-list-render.js`、`modules/sidebar-pin-color.js`
- **C3（2 个文件）**：`modules/debug-features-hooks.js`、`modules/debug-panel-host.js`
- **C4（2 个文件）**：`modules/thread-store-domain.js`、`modules/workspace-actions.js`
- **C5（2 个文件）**：`modules/p2-w2-3a-queue-projection.js`、`modules/sse-client.js`
- **C6（2 个文件）**：`modules/input-composer.js`、`modules/persistent-input.js`

## 2. 零引用桥键（241 个，按域分组）

处理标记：**直接删** 164 个（删掉注册即可）；**搬初值** 10 个（初值搬回所属域模块后删）；**先改测试** 47 个（测试改成直接引用后删）；**搬初值+先改测试** 20 个。其中 52 个来自循环注册。

- `app-core`（65）：`CHAT_PROCESS_VISIBILITY_KEY` `PH_STYLE_WORKSPACE_AGENT_IDS` `_agentCallActive` `_agentRuntimeCache` `_autoTitleTriggered` `_interruptSuppression` `_lastChoiceAlertCheckAt` `_lastInterruptUserActionAt` `_phSearchTimer` `_progScrollCooldownUntil` `_seenChoiceAlertIds` `_userCollapseStateByContext` `_userCollapsedMsgs` `_userExpandedMsgs` `_userExpandedReasoning` `assemblyControlPanelOpen` `assemblyDraftRenderTimer` `assemblyLaunchInProgress` `assemblySideRailRevealTimer` `chatViewportFollowRaf` `chatViewportFollowToken` `chatViewportFollowTransition` `chatViewportMutationObserver` `chatViewportObserverQuietUntil` `chatViewportObserverSuppressDepth` `chatViewportObserversReady` `chatViewportResizeObserver` `chatViewportSettlementContext` `chatViewportSettlementRaf` `chatViewportSettlementTimer` `chatViewportSettlementToken` `contextMenuAgentId` `contextMenuAgentMode` `contextMenuCompactAction` `contextMenuFeatureRepoPackageId` `contextMenuProjectAgentId` `contextMenuProjectId` `createCallInterruptHost`［先改测试］ `currentLogs` `currentLogsSignature` `currentLogsTruncation` `currentMcpInfo` `followLatestEnabled`［先改测试］ `followLatestEntryUntil` `lastFeatureTemplateReloadAt` `lastManualScrollIntentAt` `loadedAgentDetailIds`［先改测试］ `logFilters` `pendingPrebuiltAgentIds` `phSearchQuery` `phSessionSortMode` `prebuiltSessionSwitchInFlight` `repoSearchQuery` `repoSourceFilter` `restartingRuntimeIds` `savedPhTabState` `selectedFeatureName` `selectedOverviewLifecycle` `selectedRepositoryPackageId` `showChatProcess`［先改测试］ `suppressFollowScrollEvent`［先改测试］ `suppressSidebarRerender` `templateWarmupToken` `workspaceSurfaceModePreferences`［先改测试］ `workspaceSurfaceScrollCache`
- `workspace-blocks`（20）：`ASSEMBLY_BUNDLE_FEATURES` `ASSEMBLY_PRESET_FEATURES` `buildAssemblyGeneratedPrompt` `getAssemblyFeatureLabel` `getAssemblyPresetDescription` `getAssemblyPresetLabel` `getAssemblyPromptValue` `getAssemblyStageLabel` `getFeatureTypeLabel` `getRepoLocaleText` `parseWorkspaceListField` `renderAssemblyWorkbenchBlock` `renderFeatureRepositoryBlock` `renderFlowEditorBlock` `renderWorkspaceActionGroup` `renderWorkspaceForm` `renderWorkspaceHero` `renderWorkspaceLauncherGrid` `renderWorkspaceStatusGrid` `shouldRenderBlock`
- `render-entry`（12）：`_lastRenderedChatSig`［搬初值+先改测试］ `currentProjectDocsetOpen`［搬初值］ `currentProjectDocsetPage`［搬初值］ `currentProjectRequirementEdit`［搬初值］ `currentWorkspaceArtifactDetail`［搬初值+先改测试］ `currentWorkspaceDocsetDetail`［搬初值+先改测试］ `currentWorkspaceTab`［搬初值+先改测试］ `lastRenderedWorkspaceHtml`［搬初值+先改测试］ `lastRenderedWorkspaceScrollKey`［搬初值］ `shouldAnimateWorkspaceSurface`［搬初值］ `unitModePreferences`［搬初值+先改测试］ `workspaceSurfaceScrollSaveRaf`［搬初值+先改测试］
- `assembly-data`（12）：`getAssemblyDisplayName` `getAssemblyEditorMode` `getAssemblyEnvironmentState` `getAssemblyEnvironmentStatusLabel` `getAssemblyEnvironmentStatusTone` `getAssemblySavedConfigSummary` `getAssemblySessionStatus` `getWorkspaceFormDraft` `isAssemblySession` `isAssemblySessionRunning` `normalizeAssemblyDraft` `renderAssemblyStatusChip`
- `chat-viewport`（8）：`cancelChatScrollSettlement` `consumePendingChatScrollRestore` `consumePendingChatViewportAnchor` `ensureChatViewportObservers` `getChatScrollContextKey` `getToggleButtonLabel`［先改测试］ `lockChatViewportToBottomNow` `updateFollowLatestButton`［先改测试］
- `assembly-actions`（8）：`deleteAssemblySessionRecord` `deleteSavedAssemblyConfig` `getSavedAssemblyConfigs` `launchAssemblyConfig` `launchSavedAssemblyRun` `loadAssemblySessionIntoDraft` `loadSavedAssemblyConfig` `resetAssemblyDraft`
- `rollback-dialog`（7）：`_compactTimerInterval`［先改测试］ `_partialCompactInFlight`［先改测试］ `_partialCompactRuntimeId`［先改测试］ `_rollbackDialogOpen`［先改测试］ `clearPartialCompactState`［先改测试］ `readPartialCompactStartedAt`［先改测试］ `writePartialCompactStartedAt`［先改测试］
- `session-view-storage`（6）：`TOOL_NAMES`［搬初值+先改测试］ `currentInputRequests`［搬初值+先改测试］ `currentMessages`［搬初值+先改测试］ `currentOverviewSnapshot`［搬初值+先改测试］ `currentTodoPlan`［搬初值+先改测试］ `toolRenderConfigs`［搬初值+先改测试］
- `orchestration`（6）：`_chatLoadingSession`［搬初值］ `_navigationGuardEpoch`［搬初值+先改测试］ `_pendingSessionNavigation`［搬初值+先改测试］ `_restoredScrollTop`［搬初值+先改测试］ `pendingSwitchSerial`［搬初值］ `pendingSwitchTarget`［搬初值+先改测试］
- `fw-config-panel`（6）：`fwRerender` `renderFWConfirmDialog` `renderFWCreateDialog` `renderFWFeatureImportDialog` `renderFWPromptDialog` `renderFWSwitchProjectDialog`
- `message-timeline`（5）：`attachMessagesTimestamps` `formatChatTimestamp` `prependTimeSeparatorHtml` `renderTimeSeparatorHtml` `resolveEchoTimeSeparator`
- `overview-data`（5）：`getHookInspectorSignature` `getOverviewSignature` `normalizeHookInspector` `normalizeOverviewSnapshot` `shortenSourcePath`
- `lazy-tool-content`（5）：`clearProcessDistance`［先改测试］ `freezeProcessWindowing`［先改测试］ `runLandingCollapseScan`［先改测试］ `setProcessWindowingDisabled`［先改测试］ `unfreezeProcessWindowing`［先改测试］
- `input-queue`（5）：`_lastQueueBubbleSignature` `_localQueuedInputPending` `_pendingQueuedCount` `_queuedProjectionRuntimeId` `_queuedTexts`
- `template-engine`（5）：`applyTemplate` `clearTruncatedHighlightData` `getToolRenderTemplate` `parseToolResult` `renderJsonHighlight`
- `agent-store`（4）：`expandedProjectIds`［搬初值+先改测试］ `lastAgentListRefreshAt`［搬初值+先改测试］ `lastCallStateRefreshAt`［搬初值］ `loadAgentsInFlight`［搬初值+先改测试］
- `i18n-environment`（4）：`applyLanguage`［先改测试］ `applyTheme`［先改测试］ `currentTheme`［搬初值］ `showAgentStartError`［先改测试］
- `debug-overview`（4）：`closeFeatureDetails` `openFeatureDetails`［先改测试］ `renderMonitorPanel` `renderStructurePanel`［先改测试］
- `app-ui`（4）：`refreshVisibleWorkspacePanelData` `registerFeaturePanel`［先改测试］ `renderFWFeatures` `syncAppChatInputSlot`
- `debug-features-hooks`（2）：`renderFeaturesPanel`［先改测试］ `renderReverseHooksPanel`［先改测试］
- `identity`（2）：`_deriveRuntimeSessionIdFromAgents`［先改测试］ `setViewerSessionBinding`［先改测试］
- `input-actions`（2）：`autoResize`［先改测试］ `canRollbackMessage`
- `chat-row-visibility`（2）：`refreshMeasuredChatRows`［先改测试］ `revealMeasuredChatRow`［先改测试］
- `session-list-render`（2）：`onPhSessionDragStart` `renderWorkspaceSessionList`
- `session-view-commit`（2）：`commitSessionViewPatch` `isSessionViewInputRequestsCurrent`
- `stream-draft-logic`（2）：`planStreamDraftCancel`［先改测试］ `planStreamDraftMutation`［先改测试］
- `todo-plan`（2）：`normalizeTodoPlan` `renderPlanPanel`
- `voice-input-api`（2）：`_initAudioCues` `_playVoiceSound`
- `workspace-docset`（2）：`renderProjectDocsetBlock` `renderWorkspaceArtifactsBlock`
- `panel-layout-state`（1）：`featurePanelWidth`［搬初值］
- `chat-loading`（1）：`beginChatLoadingSession`
- `chat-process-visibility`（1）：`applyConversationProcessState`
- `chat-renderer`（1）：`renderChatEmptyState`
- `context-menu`（1）：`openCompactMenu`［先改测试］
- `debug-logs`（1）：`renderLogsPanel`［先改测试］
- `debug-mcp`（1）：`renderMcpPanel`［先改测试］
- `debug-panel-host`（1）：`toggleFeaturePanel`
- `debug-preflight`（1）：`renderPreflightPanel`［先改测试］
- `dom-refs`（1）：`currentAgentTitle`［先改测试］
- `feature-config`（1）：`renderFWFeatureSettings`
- `markdown-utils`（1）：`enhanceMarkdownTables`
- `mcp-gateway-ui`（1）：`openMcpGateway`
- `model-preset-cache`（1）：`ensureClawModelPresets`
- `model-settings`（1）：`renderSettingsOverlay`
- `recap-hint`（1）：`_recapPendingTrigger`［先改测试］
- `input-call-elapsed`（1）：`_lastCallFinishTime`
- `persistent-input-api`（1）：`interruptAgent`［先改测试］
- `project-data`（1）：`canEnterWorkspaceChat`［先改测试］
- `proxy-overlay`（1）：`openProxySettings`［先改测试］
- `remote-claw-settings`（1）：`openRemoteClawSettings`
- `remote-connections`（1）：`openRemoteConnectionsManager`
- `rollback-dialog-runtime`（1）：`requestRollbackEdit`［先改测试］
- `runtime-status`（1）：`_lastRenderedNotificationRuntime`
- `sidebar-pin-color`（1）：`onSidebarPinPointerDown`［先改测试］
- `sidebar-render`（1）：`getAgentListRenderSignature`
- `speech-config-cache`（1）：`ensureClawSpeechModelConfig`
- `time-format`（1）：`formatRelativeTime`
- `tool-progress`（1）：`resolveToolProgressForCall`
- `voice-input`（1）：`_voiceTranscribing`［先改测试］

其中 16 个域的全部桥键都已无人引用（共 34 个键），这些域的 `KernelState.claim(` 调用可以整个删掉：`rollback-dialog`（7）、`message-timeline`（5）、`lazy-tool-content`（5）、`debug-features-hooks`（2）、`chat-row-visibility`（2）、`session-list-render`（2）、`stream-draft-logic`（2）、`panel-layout-state`（1）、`debug-preflight`（1）、`feature-config`（1）、`mcp-gateway-ui`（1）、`input-call-elapsed`（1）、`proxy-overlay`（1）、`remote-claw-settings`（1）、`rollback-dialog-runtime`（1）、`speech-config-cache`（1）。

## 3. 循环注册的 7 处

桥债门禁按 `KernelState.defineKey(` 的文本出现次数计数，循环注册整处只算一次。

| 位置 | 域 | 键数 | 其中零引用 |
|---|---|---:|---:|
| `app-main.js:1178` | `app-main` | 27 | 0 |
| `app-ui.js:2568` | `app-ui` | 23 | 4 |
| `modules/assembly-actions.js:1180` | `assembly-actions` | 19 | 8 |
| `modules/assembly-data.js:660` | `assembly-data` | 15 | 12 |
| `modules/fw-config-panel.js:1119` | `fw-config-panel` | 19 | 6 |
| `modules/p2-w2-10-workspace-docset.js:685` | `workspace-docset` | 4 | 2 |
| `modules/workspace-blocks.js:992` | `workspace-blocks` | 23 | 20 |

## 4. `app-core.js` 里的跨域注册

| 域 | 注册数 | 其中零引用（要把初值搬回该域） |
|---|---:|---|
| `render-entry` | 13 | `_lastRenderedChatSig` `currentProjectDocsetOpen` `currentProjectDocsetPage` `currentProjectRequirementEdit` `currentWorkspaceArtifactDetail` `currentWorkspaceDocsetDetail` `currentWorkspaceTab` `lastRenderedWorkspaceHtml` `lastRenderedWorkspaceScrollKey` `shouldAnimateWorkspaceSurface` `unitModePreferences` `workspaceSurfaceScrollSaveRaf` |
| `session-view-storage` | 10 | `TOOL_NAMES` `currentInputRequests` `currentMessages` `currentOverviewSnapshot` `currentTodoPlan` `toolRenderConfigs` |
| `orchestration` | 8 | `_chatLoadingSession` `_navigationGuardEpoch` `_pendingSessionNavigation` `_restoredScrollTop` `pendingSwitchSerial` `pendingSwitchTarget` |
| `agent-store` | 7 | `expandedProjectIds` `lastAgentListRefreshAt` `lastCallStateRefreshAt` `loadAgentsInFlight` |
| `call-interrupt` | 4 | — |
| `i18n-environment` | 2 | `currentTheme` |
| `agent-loader` | 1 | — |
| `panel-layout-state` | 1 | `featurePanelWidth` |

## 5. 模块间调用关系：单独改成 import 是否成环

原生模块之间的调用关系共 520 条（按「调用方模块 → 提供方模块」去重），对应 2104 处调用。逐条判断的结果：

- 单独改安全：435 条、1755 处、321 个键。
- 落在现有循环内部：0 条、0 处、0 个键。没有调用关系落在这一类。
- 单独改不安全：85 条、349 处、79 个键。其中 29 条会造出全新的循环，其余会让 C1–C6 中的某个或某几个变大。

这 435 条可以全部改完而不产生任何新循环：按「处数多的先改」和「处数少的先改」两种顺序各做一次贪心，结果相同。其余 85 条只要加上去就会出现新循环或让现有循环变大，加别的调用关系也不会改变这一点，必须先处理循环本身。

### 不安全的调用关系（按调用方模块分组）

- `modules/sidebar-render.js`（63 处）
  - → `modules/sidebar-operations.js`（使 C1 变大）：`captureSidebarSnapshotToken`(2) `getSidebarOperationVersion`(2) `isSidebarSnapshotTokenCurrent`(2) `listSidebarOperations`(2) `mergeWorkspaceSessionSnapshots`(2) `queueSidebarDiagnosticEvent`(2) `reconcilePendingRuntimeStops`(2)
  - → `modules/project-data.js`（使 C1 变大）：`ensurePhProjectEntitiesLoaded`(4) `getAgentWorkspaceState`(1) `getPhSessionOwnershipParams`(6) `phProjectEntities`(1)
  - → `app-main.js`（新增循环）：`groupConnectedAgents`(1) `isAgentActive`(1) `isRuntimeItemActive`(2) `updateCurrentAgentChrome`(2)
  - → `modules/ph-project-actions.js`（使 C1、C2 变大）：`phLoadProjectSessions`(3) `phSwitchProject`(2)
  - → `app-ui.js`（使 C1、C2 变大）：`closeCtxMenu`(2) `setPreferredUnitMode`(1) `showCtxMenu`(2)
  - → `modules/ctx-menu-items.js`（使 C1、C2 变大）：`dispatchCtxAction`(1) `getCtxMenuItems`(3)
  - → `modules/runtime-switch-host.js`（使 C1 变大）：`switchAgent`(3)
  - → `modules/workspace-entry-host.js`（使 C1 变大）：`handlePrebuiltAgentClick`(3)
  - → `modules/agent-call-states-engine.js`（新增循环）：`collectActiveCallRuntimeIds`(1) `refreshAgentCallStates`(1)
  - → `modules/sse-client.js`（使 C1、C2、C4、C5 变大）：`isSseActive`(2)
  - → `modules/thread-store-domain.js`（使 C1、C2、C4 变大）：`openConversationTarget`(2)
  - → `modules/workspace-surface-host.js`（使 C1 变大）：`selectWorkspaceSurface`(2)
  - → `modules/agent-loader-host.js`（使 C1 变大）：`loadAgentDetail`(1)
  - → `modules/ctx-menu-handlers.js`（使 C1、C2 变大）：`openAgentActions`(1)
  - → `modules/session-data-loader-host.js`（使 C1 变大）：`loadAgentData`(1)
- `modules/ctx-menu-items.js`（37 处）
  - → `app-ui.js`（使 C2 变大）：`closeCtxMenu`(20) `renderCurrentMainView`(13)
  - → `modules/workspace-actions.js`（使 C2、C4 变大）：`runWorkspaceAction`(4)
- `modules/chat-viewport.js`（27 处）
  - → `app-ui.js`（新增循环）：`isChatSurfaceActive`(15) `shouldRenderWorkspaceSurface`(12)
- `modules/runtime-status.js`（25 处）
  - → `modules/sidebar-operations.js`（使 C1 变大）：`findSidebarOperation`(4) `isRuntimeStopPending`(2) `listSidebarOperations`(2)
  - → `modules/project-data.js`（使 C1 变大）：`getPathLeaf`(3) `resolveSidebarChildProjectGroup`(2)
  - → `modules/sidebar-render.js`（新增循环）：`renderAgentList`(4)
  - → `modules/template-engine.js`（使 C1 变大）：`getToolDisplayName`(3)
  - → `modules/session-mutation.js`（使 C1 变大）：`getSessionReplacementMutation`(2)
  - → `app-main.js`（新增循环）：`toEpochMs`(2)
  - → `modules/sidebar-pin-color.js`（使 C1、C2 变大）：`SIDEBAR_TODO_COLORS`(1)
- `modules/assembly-actions.js`（21 处）
  - → `app-ui.js`（使 C1、C2 变大）：`renderCurrentMainView`(17) `setPreferredUnitMode`(3)
  - → `modules/workspace-actions.js`（使 C1、C2、C4 变大）：`runWorkspaceAction`(1)
- `modules/i18n-environment-state.js`（14 处）
  - → `modules/runtime-status.js`（新增循环）：`lastNotificationStatusPayload`(3) `updateNotificationStatus`(2)
  - → `modules/debug-panel-host.js`（使 C3 变大）：`renderFeaturePanel`(1) `syncRailButtons`(2)
  - → `modules/app-info.js`（新增循环）：`renderBrandCard`(2)
  - → `app-main.js`（新增循环）：`updateCurrentAgentChrome`(2)
  - → `modules/sidebar-render.js`（新增循环）：`renderAgentList`(1)
  - → `app-ui.js`（使 C1、C2、C3 变大）：`renderCurrentMainView`(1)
- `modules/ph-project-actions.js`（14 处）
  - → `app-ui.js`（使 C2 变大）：`renderCurrentMainView`(12) `renderWorkspaceSurface`(2)
- `modules/chat-renderer.js`（11 处）
  - → `app-ui.js`（新增循环）：`isChatSurfaceActive`(10) `renderCurrentMainView`(1)
- `modules/feature-config.js`（8 处）
  - → `app-ui.js`（使 C1、C2 变大）：`renderCurrentMainView`(8)
- `modules/session-dialogs.js`（8 处）
  - → `app-ui.js`（使 C2 变大）：`renderCurrentMainView`(3) `setPreferredUnitMode`(3) `upsertConnectedAgent`(2)
- `modules/lazy-tool-content.js`（7 处）
  - → `modules/chat-renderer.js`（新增循环）：`settleAllRowCollapseStates`(2) `syncRowCollapseState`(5)
- `modules/p2-w2-3b-rollback-domain.js`（7 处）
  - → `app-main.js`（新增循环）：`_getSessionInputCacheKey`(6)
  - → `modules/input-render.js`（新增循环）：`notifyInputSurfaceChanged`(1)
- `modules/session-mutation.js`（7 处）
  - → `app-ui.js`（使 C2 变大）：`renderCurrentMainView`(5) `setPreferredUnitMode`(1) `upsertConnectedAgent`(1)
- `modules/workspace-blocks.js`（5 处）
  - → `app-ui.js`（使 C1、C2 变大）：`renderAssemblyWorkbenchStageFlow`(1) `renderCurrentMainView`(3)
  - → `modules/workspace-actions.js`（使 C1、C2、C4 变大）：`runWorkspaceAction`(1)
- `modules/fw-config-panel.js`（5 处）
  - → `app-ui.js`（使 C1、C2 变大）：`renderCurrentMainView`(3) `renderFWDetail`(1) `renderFWList`(1)
- `modules/p2-w2-10-workspace-docset.js`（5 处）
  - → `app-ui.js`（新增循环）：`renderCurrentMainView`(5)
- `modules/trim-page.js`（5 处）
  - → `app-ui.js`（使 C2 变大）：`renderCurrentMainView`(2) `setPreferredUnitMode`(2) `upsertConnectedAgent`(1)
- `modules/chat-context-bar.js`（5 处）
  - → `app-ui.js`（新增循环）：`getRuntimeAwareAgentRecord`(3) `isChatSurfaceActive`(1) `shouldRenderWorkspaceSurface`(1)
- `modules/chat-scroll.js`（5 处）
  - → `app-ui.js`（新增循环）：`closeCtxMenu`(1) `isChatSurfaceActive`(2) `shouldRenderWorkspaceSurface`(2)
- `modules/debug-overview.js`（4 处）
  - → `app-ui.js`（使 C1、C2、C3 变大）：`getRuntimeAwareAgentName`(1) `getRuntimeAwareAgentRecord`(1) `renderCurrentMainView`(1)
  - → `modules/debug-panel-host.js`（使 C3 变大）：`renderFeaturePanel`(1)
- `modules/ph-thread-history.js`（4 处）
  - → `modules/workspace-actions.js`（使 C2、C4 变大）：`runWorkspaceAction`(4)
- `modules/ph-topic-detail.js`（4 处）
  - → `modules/workspace-actions.js`（使 C2、C4 变大）：`runWorkspaceAction`(2)
  - → `app-ui.js`（使 C2 变大）：`renderCurrentMainView`(2)
- `modules/debug-summary-upload.js`（4 处）
  - → `app-ui.js`（使 C1、C2 变大）：`renderCurrentMainView`(4)
- `modules/debug-logs.js`（4 处）
  - → `app-ui.js`（新增循环）：`updateLogFilter`(4)
- `modules/dom-refs.js`（3 处）
  - → `modules/p2-w2-10-workspace-docset.js`（使 C1 变大）：`toggleProjectDocsetOverlay`(2)
  - → `modules/chat-process-visibility.js`（新增循环）：`toggleChatProcessVisibility`(1)
- `modules/chat-process-visibility.js`（3 处）
  - → `modules/chat-renderer.js`（新增循环）：`render`(1) `syncCollapseStates`(1)
  - → `app-ui.js`（新增循环）：`isChatSurfaceActive`(1)
- `modules/chat-row-visibility.js`（3 处）
  - → `modules/chat-viewport.js`（新增循环）：`applyChatViewportAnchor`(1) `captureChatViewportAnchor`(1) `runWithSuppressedChatViewportObservers`(1)
- `modules/session-list-render.js`（3 处）
  - → `modules/workspace-actions.js`（使 C2、C4 变大）：`runWorkspaceAction`(2)
  - → `app-ui.js`（使 C2 变大）：`renderCurrentMainView`(1)
- `modules/ph-session-list.js`（3 处）
  - → `app-ui.js`（使 C2 变大）：`closeCtxMenu`(1) `renderCurrentMainView`(1) `showCtxMenu`(1)
- `modules/thread-store.js`（3 处）
  - → `app-ui.js`（新增循环）：`renderCurrentMainView`(3)
- `modules/input-actions.js`（2 处）
  - → `modules/chat-renderer.js`（使 C1 变大）：`getMessageRollbackEditActionHtml`(1)
  - → `modules/persistent-input.js`（使 C6 变大）：`_syncPersistentActionButton`(1)
- `modules/reference-drop-targets.js`（2 处）
  - → `modules/persistent-input.js`（使 C6 变大）：`_renderAttachmentPreview`(2)
- `modules/session-view-state.js`（2 处）
  - → `app-main.js`（新增循环）：`getCurrentHostAgentRecord`(2)
- `modules/identity.js`（2 处）
  - → `app-main.js`（新增循环）：`getCurrentAgentRecord`(2)
- `modules/agent-data-loader.js`（2 处）
  - → `app-ui.js`（使 C1、C2 变大）：`renderCurrentMainView`(1) `resetRuntimeBackedSurfaceState`(1)
- `modules/agent-loader-host.js`（2 处）
  - → `app-ui.js`（使 C1、C2 变大）：`renderCurrentMainView`(2)
- `modules/assembly-data.js`（2 处）
  - → `app-ui.js`（使 C1、C2 变大）：`renderCurrentMainView`(2)
- `modules/chat-loading-host.js`（2 处）
  - → `app-ui.js`（使 C1、C2 变大）：`renderCurrentMainView`(2)
- `modules/remote-connections.js`（2 处）
  - → `app-ui.js`（新增循环）：`renderCurrentMainView`(2)
- `modules/sidebar-operations.js`（2 处）
  - → `app-ui.js`（使 C1、C2 变大）：`renderCurrentMainView`(2)
- `modules/input-model-switcher.js`（2 处）
  - → `app-ui.js`（使 C1、C2 变大）：`getRuntimeAwareAgentRecord`(2)
- `modules/debug-panel-host.js`（2 处）
  - → `app-ui.js`（使 C3 变大）：`_cascadeCentralWidth`(2)
- `i18n.js`（1 处）
  - → `modules/i18n-environment-state.js`（新增循环）：`currentLanguage`(1)
- `modules/session-ui.js`（1 处）
  - → `modules/workspace-actions.js`（使 C1、C2、C4 变大）：`runWorkspaceAction`(1)
- `modules/workspace-surface-host.js`（1 处）
  - → `app-ui.js`（使 C1、C2 变大）：`createWorkspaceSurfaceHost`(1)
- `modules/ph-session-move.js`（1 处）
  - → `app-ui.js`（使 C2 变大）：`renderCurrentMainView`(1)
- `modules/template-engine.js`（1 处）
  - → `app-ui.js`（使 C1、C2 变大）：`renderCurrentMainView`(1)
- `modules/input-helpers.js`（1 处）
  - → `app-ui.js`（新增循环）：`shouldRenderWorkspaceSurface`(1)
- `modules/input-render.js`（1 处）
  - → `app-ui.js`（新增循环）：`isChatSurfaceActive`(1)
- `modules/workspace-docset.js`（1 处）
  - → `app-ui.js`（新增循环）：`ensureUnitMode`(1)

### 互相调用的模块对（58 对）

`app-core.js` ↔ `app-main.js`；`app-core.js` ↔ `modules/todo-plan.js`；`app-main.js` ↔ `app-ui.js`；`app-main.js` ↔ `modules/application-startup-host.js`；`app-main.js` ↔ `modules/auto-title.js`；`app-main.js` ↔ `modules/chat-context-bar.js`；`app-main.js` ↔ `modules/debug-panel-host.js`；`app-main.js` ↔ `modules/input-composer.js`；`app-main.js` ↔ `modules/input-model-switcher.js`；`app-main.js` ↔ `modules/metadata-commit-host.js`；`app-main.js` ↔ `modules/persistent-input.js`；`app-main.js` ↔ `modules/poll-coordinator-host.js`；`app-main.js` ↔ `modules/poll-cycle-host.js`；`app-main.js` ↔ `modules/poll-maintenance-host.js`；`app-main.js` ↔ `modules/project-data.js`；`app-main.js` ↔ `modules/runtime-not-found-host.js`；`app-main.js` ↔ `modules/runtime-poll-host.js`；`app-main.js` ↔ `modules/runtime-status.js`；`app-main.js` ↔ `modules/runtime-switch-host.js`；`app-main.js` ↔ `modules/sidebar-render.js`；`app-main.js` ↔ `modules/thread-store.js`；`app-main.js` ↔ `modules/workspace-actions.js`；`app-ui.js` ↔ `modules/agent-loader-host.js`；`app-ui.js` ↔ `modules/assembly-actions.js`；`app-ui.js` ↔ `modules/assembly-data.js`；`app-ui.js` ↔ `modules/debug-overview.js`；`app-ui.js` ↔ `modules/fw-config-panel.js`；`app-ui.js` ↔ `modules/i18n-environment-state.js`；`app-ui.js` ↔ `modules/ph-project-actions.js`；`app-ui.js` ↔ `modules/ph-session-list.js`；`app-ui.js` ↔ `modules/session-readonly-view.js`；`app-ui.js` ↔ `modules/thread-store.js`；`app-ui.js` ↔ `modules/workspace-actions.js`；`app-ui.js` ↔ `modules/workspace-blocks.js`；`modules/app-chat-input.js` ↔ `modules/voice-input.js`；`modules/choice-input.js` ↔ `modules/input-render.js`；`modules/ctx-menu-handlers.js` ↔ `modules/sidebar-render.js`；`modules/ctx-menu-items.js` ↔ `modules/sidebar-render.js`；`modules/debug-panel-host.js` ↔ `modules/rail-customize.js`；`modules/input-composer.js` ↔ `modules/thread-store.js`；`modules/input-composer.js` ↔ `modules/voice-input.js`；`modules/input-render.js` ↔ `modules/persistent-input.js`；`modules/input-render.js` ↔ `modules/session-view-state.js`；`modules/overview-data.js` ↔ `modules/session-view-state.js`；`modules/p2-w2-10-workspace-docset.js` ↔ `modules/workspace-docset.js`；`modules/persistent-input.js` ↔ `modules/runtime-status.js`；`modules/persistent-input.js` ↔ `modules/sidebar-render.js`；`modules/persistent-input.js` ↔ `modules/thread-store.js`；`modules/persistent-input.js` ↔ `modules/voice-input.js`；`modules/remote-connections.js` ↔ `modules/sidebar-render.js`；`modules/runtime-status.js` ↔ `modules/session-view-state.js`；`modules/runtime-switch-host.js` ↔ `modules/thread-store.js`；`modules/sidebar-layout.js` ↔ `modules/sidebar-render.js`；`modules/sidebar-operations.js` ↔ `modules/sidebar-render.js`；`modules/sidebar-render.js` ↔ `modules/sse-client.js`；`modules/sidebar-render.js` ↔ `modules/thread-store-domain.js`；`modules/sidebar-render.js` ↔ `modules/thread-store.js`；`modules/thread-store.js` ↔ `modules/workspace-actions.js`

### 引用形态与提供方的导出情况

被其它模块引用的 365 个键，按引用形态拆开共 2102 处：函数调用 1503 处，把函数当值传递或判断其是否存在的读取 598 处，写入 1 处。

- 函数型键（至少被调用一次）：339 个。
- 状态型键（只被读取，从不调用）：26 个。其它模块对它们只有读 254 处、写 1 处。状态模块的现成写法是 `export let` 加导出的 setter（例 `modules/agent-store-state.js`）：读改成 import 这个名字，写调用 setter。

提供方是否已经导出同名符号（改成 import 的前提）：已导出 292 个；顶层已有声明、只差加 `export` 的 34 个；名字不对应顶层声明（函数定义在闭包或宿主对象里，要先导出出来）的 39 个。状态型键里已被状态模块导出成可变绑定的 15 个；还没有的是：currentLanguage(非顶层声明) __clawAuthReady(非顶层声明) container(顶层未导出) featurePanelBody(顶层未导出) _sessionInputCache(非顶层声明) RemoteConnections(非顶层声明) currentRuntimeConnected(无认领模块) lastNotificationStatusPayload(无认领模块) _voiceRecording(非顶层声明) _voiceStopping(非顶层声明) _voicePendingSend(非顶层声明)。

| 提供方文件 | 顶层声明待加 `export` | 名字不对应顶层声明 |
|---|---|---|
| `app-main.js` | 27 个：getCurrentHostAgentRecord getCurrentRuntimeRecord getCurrentAgentRecord updateCurrentAgentChrome isAgentActive groupConnectedAgents isRuntimeItemActive toEpochMs getInputSurfaceMode markSessionLoading markActionLoading clearSessionLoading applyOptimisticWorkspaceSession _getSessionInputCacheKey _scheduleInspectorRefresh createWorkspaceEntryHost createWorkspaceSessionNavigationHost createCompactResumeHost createRuntimeSwitchHost createPollCoordinatorHost createRuntimeNotFoundHost createCommittedViewRendererHost createMetadataCommitHost createPollMaintenanceHost createRuntimePollHost createPollCycleHost createApplicationStartupHost | 0 个： |
| `modules/runtime-status.js` | 4 个：updateNotificationStatus applyContextGuardStatus resetRuntimeStatusForSwitch ensureChatRuntimeIndicator | 2 个：currentRuntimeConnected lastNotificationStatusPayload |
| `app-core.js` | 0 个： | 5 个：currentLanguage getNotificationCallStartedAt markInterruptPending isInterruptSuppressed clearInterruptSuppression |
| `modules/agent-loader-host.js` | 0 个： | 3 个：loadFeatureTemplateMap reloadFeatureTemplateMap loadAgentDetail |
| `modules/voice-input.js` | 0 个： | 3 个：_voiceRecording _voiceStopping _voicePendingSend |
| `modules/agent-call-states-engine.js` | 0 个： | 2 个：collectActiveCallRuntimeIds refreshAgentCallStates |
| `modules/dom-refs.js` | 2 个：container featurePanelBody | 0 个： |
| `modules/poll-coordinator-host.js` | 0 个： | 2 个：poll schedulePoll |
| `modules/poll-maintenance-host.js` | 0 个： | 2 个：refreshUnfocusedPoll _runPollTailLowFrequency |
| `modules/runtime-status-loader-host.js` | 0 个： | 2 个：refreshCurrentRuntimeStatus refreshContextGuardStatus |
| `modules/runtime-switch-host.js` | 0 个： | 2 个：switchAgent requestSwitch |
| `modules/session-view-commit-host.js` | 0 个： | 2 个：isSessionViewTokenCurrent commitSessionViewState |
| `modules/agent-snapshot-loader-host.js` | 0 个： | 1 个：loadAgents |
| `modules/application-startup-host.js` | 0 个： | 1 个：startApplication |
| `modules/auth-client.js` | 0 个： | 1 个：__clawAuthReady |
| `modules/chat-loading-host.js` | 0 个： | 1 个：clearChatLoadingSession |
| `modules/debug-panel-host.js` | 1 个：syncPanelBodyHtmlCache | 0 个： |
| `modules/i18n-host.js` | 0 个： | 1 个：t |
| `modules/input-composer.js` | 0 个： | 1 个：_sessionInputCache |
| `modules/metadata-commit-host.js` | 0 个： | 1 个：commitMetadataUpdate |
| `modules/poll-cycle-host.js` | 0 个： | 1 个：runPollCycle |
| `modules/rail-customize.js` | 0 个： | 1 个：applyRailConfig |
| `modules/remote-connections.js` | 0 个： | 1 个：RemoteConnections |
| `modules/runtime-not-found-host.js` | 0 个： | 1 个：handleCoreResponsesNotFound |
| `modules/runtime-poll-host.js` | 0 个： | 1 个：runRuntimePoll |
| `modules/session-data-loader-host.js` | 0 个： | 1 个：loadAgentData |
| `modules/workspace-entry-host.js` | 0 个： | 1 个：handlePrebuiltAgentClick |

## 6. 页面加载时执行的引用（55 处）

这些引用在模块加载阶段就会执行。改成直接引用后，不能在这个阶段读到尚未初始化的值。

### 模块顶层（31 处）

- `app-main.js:191` — `createP2BootstrapPollHost`（单独改安全）
- `app-ui.js:177` — `createP2BootstrapAppUiStateHost`（单独改安全）
- `modules/agent-call-states-engine.js:178` — `getNotificationCallStartedAt`（单独改安全）
- `modules/agent-call-states-engine.js:179` — `isInterruptSuppressed`（单独改安全）
- `modules/agent-call-states-engine.js:180` — `clearInterruptSuppression`（单独改安全）
- `modules/application-startup-host.js:9` — `createApplicationStartupHost`（单独改安全）
- `modules/compact-resume-host.js:3` — `createCompactResumeHost`（单独改安全）
- `modules/metadata-commit-host.js:7` — `createMetadataCommitHost`（单独改安全）
- `modules/p2-bootstrap-assembly.js:14` — `createP2BootstrapAssemblyHost`（单独改安全）
- `modules/p2-bootstrap-call-activity.js:23` — `createP2BootstrapCallActivityHost`（单独改安全）
- `modules/p2-bootstrap-chat-surface.js:23` — `createP2BootstrapChatSurfaceHost`（单独改安全）
- `modules/p2-bootstrap-context-menu.js:18` — `createP2BootstrapContextMenuHost`（单独改安全）
- `modules/p2-bootstrap-debug-panel.js:16` — `createP2BootstrapDebugPanelHost`（单独改安全）
- `modules/p2-bootstrap-ph-session.js:15` — `createP2BootstrapPhSessionHost`（单独改安全）
- `modules/p2-bootstrap-session-switch.js:14` — `createP2BootstrapSessionSwitchHost`（单独改安全）
- `modules/p2-bootstrap-sidebar.js:22` — `createP2BootstrapSidebarHost`（单独改安全）
- `modules/poll-coordinator-host.js:3` — `createPollCoordinatorHost`（单独改安全）
- `modules/poll-cycle-host.js:9` — `createPollCycleHost`（单独改安全）
- `modules/poll-maintenance-host.js:11` — `createPollMaintenanceHost`（单独改安全）
- `modules/runtime-not-found-host.js:7` — `createRuntimeNotFoundHost`（单独改安全）
- `modules/runtime-poll-host.js:13` — `createRuntimePollHost`（单独改安全）
- `modules/runtime-switch-host.js:10` — `createRuntimeSwitchHost`（单独改安全）
- `modules/runtime-view-cache-host.js:5` — `createRuntimeViewCacheHost`（单独改安全）
- `modules/sidebar-render.js:72` — `createP2BootstrapSidebarHost`（单独改安全）
- `modules/sse-client.js:688` — `__clawAuthReady`（单独改安全）
- `modules/sse-client.js:689` — `__clawAuthReady`（单独改安全）
- `modules/thread-store-domain.js:78` — `createThreadStoreHost`（单独改安全）
- `modules/transport.js:332` — `invoke`（本域）
- `modules/transport.js:332` — `invoke`（本域）
- `modules/workspace-entry-host.js:8` — `createWorkspaceEntryHost`（单独改安全）
- `modules/workspace-session-navigation-host.js:8` — `createWorkspaceSessionNavigationHost`（单独改安全）

### 写在顶层立即执行函数里（24 处，近似识别）

- `app-main.js:1194` — `__clawAuthReady`（单独改安全）
- `app-main.js:1196` — `startApplication`（单独改安全）
- `modules/ctx-menu-handlers.js:329` — `renderAgentList`（单独改安全）
- `modules/ctx-menu-handlers.js:330` — `renderCurrentMainView`（单独改安全）
- `modules/ctx-menu-handlers.js:336` — `setPreferredUnitMode`（单独改安全）
- `modules/ctx-menu-items.js:1122` — `runWorkspaceAction`（单独改会让 C2,4 变大）
- `modules/ctx-menu-items.js:1232` — `renderAgentList`（单独改安全）
- `modules/feature-catalog.js:54` — `renderFeaturePanel`（单独改安全）
- `modules/feature-catalog.js:55` — `renderFeaturePanel`（单独改安全）
- `modules/feature-catalog.js:105` — `renderFeaturePanel`（单独改安全）
- `modules/feature-catalog.js:106` — `renderFeaturePanel`（单独改安全）
- `modules/sidebar-layout.js:79` — `renderAgentList`（单独改安全）
- `modules/thread-store.js:276` — `renderAgentList`（单独改安全）
- `modules/thread-store.js:276` — `renderAgentList`（单独改安全）
- `modules/thread-store.js:277` — `renderCurrentMainView`（单独改会新增循环）
- `modules/thread-store.js:277` — `renderCurrentMainView`（单独改会新增循环）
- `modules/thread-store.js:289` — `updateQueueIndicator`（单独改安全）
- `modules/thread-store.js:289` — `updateQueueIndicator`（单独改安全）
- `modules/workspace-blocks.js:419` — `t`（单独改安全）
- `modules/workspace-blocks.js:422` — `t`（单独改安全）
- `modules/workspace-blocks.js:423` — `t`（单独改安全）
- `modules/workspace-blocks.js:424` — `t`（单独改安全）
- `modules/workspace-blocks.js:427` — `t`（单独改安全）
- `modules/workspace-blocks.js:848` — `t`（单独改安全）

## 7. 带存在判断的引用（366 处，75 个文件）

写法是「存在才调用」，例如 `typeof window.键 === 'function'`。键被撤掉后判断为假，功能消失但不报错。

| 文件 | 处数 | 其中 `typeof` |
|---|---:|---:|
| `app-main.js` | 37 | 35 |
| `modules/sidebar-render.js` | 25 | 24 |
| `modules/runtime-status.js` | 17 | 17 |
| `app-ui.js` | 16 | 13 |
| `modules/workspace-actions.js` | 15 | 14 |
| `app-core.js` | 14 | 11 |
| `modules/thread-store.js` | 14 | 12 |
| `modules/ctx-menu-items.js` | 10 | 9 |
| `modules/debug-panel-host.js` | 10 | 7 |
| `modules/session-readonly-view.js` | 10 | 10 |
| `modules/generative-ui-panel.js` | 9 | 8 |
| `modules/input-render.js` | 9 | 4 |
| `modules/chat-renderer.js` | 8 | 7 |
| `modules/chat-context-bar.js` | 7 | 6 |
| `modules/context-guard-toggle.js` | 7 | 7 |
| `modules/persistent-input.js` | 7 | 4 |
| `modules/ph-search-locate.js` | 7 | 7 |
| `plugins/coder/index.js` | 7 | 7 |
| `modules/project-data.js` | 6 | 6 |
| `modules/i18n-environment-state.js` | 5 | 5 |
| `modules/input-model-switcher.js` | 5 | 5 |
| `modules/panel-instance-identity.js` | 5 | 0 |
| `modules/session-list-render.js` | 5 | 5 |
| `modules/slash-commands.js` | 5 | 5 |
| `modules/chat-viewport.js` | 4 | 4 |
| `modules/files-scenes.js` | 4 | 0 |
| `modules/model-settings.js` | 4 | 4 |
| `modules/ph-project-actions.js` | 4 | 3 |
| `modules/session-view-state.js` | 4 | 4 |
| `modules/sidebar-operations.js` | 4 | 4 |
| `modules/agent-data-loader.js` | 3 | 3 |
| `modules/agent-loader-host.js` | 3 | 3 |
| `modules/app-chat-input.js` | 3 | 3 |
| `modules/ph-session-move.js` | 3 | 3 |
| `modules/ph-settings.js` | 3 | 3 |
| `modules/session-ui.js` | 3 | 3 |
| `modules/slash-menu.js` | 3 | 3 |
| `modules/thread-store-domain.js` | 3 | 2 |
| `modules/workspace-agents.js` | 3 | 3 |
| `panel-plugins/session-controls.js` | 3 | 3 |
| `modules/agent-call-states-engine.js` | 2 | 1 |
| `modules/auto-title.js` | 2 | 2 |
| `modules/debug-preflight.js` | 2 | 2 |
| `modules/feature-catalog.js` | 2 | 2 |
| `modules/feature-ui-registry.js` | 2 | 2 |
| `modules/identity.js` | 2 | 2 |
| `modules/input-composer.js` | 2 | 1 |
| `modules/lazy-tool-content.js` | 2 | 2 |
| `modules/ph-thread-history.js` | 2 | 2 |
| `modules/ph-topic-detail.js` | 2 | 1 |
| `modules/rail-customize.js` | 2 | 2 |
| `modules/reference-drop-targets.js` | 2 | 1 |
| `modules/remote-connections.js` | 2 | 2 |
| `modules/session-dialogs.js` | 2 | 2 |
| `modules/sse-client.js` | 2 | 2 |
| `modules/trim-page.js` | 2 | 2 |
| `plugins/memo/index.js` | 2 | 2 |
| `modules/annotations.js` | 1 | 1 |
| `modules/bg-panel.js` | 1 | 1 |
| `modules/chat-loading-host.js` | 1 | 1 |
| `modules/chat-nav-timeline.js` | 1 | 1 |
| `modules/chat-process-visibility.js` | 1 | 1 |
| `modules/choice-input.js` | 1 | 1 |
| `modules/debug-features-hooks.js` | 1 | 1 |
| `modules/debug-summary-upload.js` | 1 | 1 |
| `modules/dir-config-dialog.js` | 1 | 1 |
| `modules/fw-config-panel.js` | 1 | 1 |
| `modules/input-actions.js` | 1 | 1 |
| `modules/runtime-mode-menu.js` | 1 | 1 |
| `modules/runtime-switch-host.js` | 1 | 0 |
| `modules/session-menu-decls.js` | 1 | 1 |
| `modules/session-reference-picker.js` | 1 | 1 |
| `modules/sidebar-pin-color.js` | 1 | 1 |
| `modules/tool-progress.js` | 1 | 1 |
| `modules/transport.js` | 1 | 1 |

## 8. 测试替身（614 处，135 个文件）

指测试里的 `window.键 = ...` 赋值，用来顶替真实函数或注入状态。模块改成直接引用后这些赋值不再传进模块。

| 测试文件 | 赋值处数 | 涉及键数 |
|---|---:|---:|
| `test/p2-w1-4-session-dialogs.test.js` | 44 | 44 |
| `test/frontend-panel-lifecycle.test.js` | 37 | 10 |
| `test/frontend-input-convergence.test.js` | 24 | 10 |
| `test/frontend-ph-search-locate.test.js` | 22 | 21 |
| `test/input-wakeup-browser-check.mjs` | 19 | 19 |
| `test/frontend-trim-page.test.js` | 18 | 17 |
| `test/frontend-ctx-menu-items.test.js` | 15 | 8 |
| `test/sidebar-layout-browser-fixture.mjs` | 15 | 15 |
| `test/p2-w1-4-bridge.test.js` | 14 | 14 |
| `test/p2-w2-4-batch.test.js` | 13 | 5 |
| `test/frontend-sidebar-close-delete.test.js` | 12 | 7 |
| `test/ph-project-frontend-projection.test.js` | 12 | 6 |
| `test/p2-w2-7-menu-session.test.js` | 11 | 6 |
| `test/frontend-input-composer.test.js` | 9 | 4 |
| `test/frontend-rollback-runtime.test.js` | 9 | 4 |
| `test/p2-w1-1-batch1-esm-compat.test.js` | 9 | 3 |
| `test/workspace-agents.test.js` | 9 | 6 |
| `test/frontend-thread-succession-sidebar.test.js` | 8 | 1 |
| `test/p2-w2-3b-app-chat-input.test.js` | 8 | 5 |
| `test/ph-project-manage-ui.test.js` | 8 | 8 |
| `test/ph-session-move-ui.test.js` | 8 | 7 |
| `test/frontend-agent-store-state-bridge.test.js` | 7 | 5 |
| `test/frontend-error-group.test.js` | 7 | 6 |
| `test/frontend-hide-process-empty-assistant.test.js` | 7 | 6 |
| `test/frontend-reference-drop-conversation-key.test.js` | 7 | 2 |
| `test/frontend-sidebar-call-states.test.js` | 7 | 5 |
| `test/remote-session-history.test.js` | 7 | 7 |
| `test/studio-directory-selection.test.js` | 7 | 7 |
| `test/welcome-browser-check.mjs` | 7 | 7 |
| `test/frontend-agent-snapshot-loader.test.js` | 6 | 4 |
| `test/frontend-append-incremental.test.js` | 6 | 5 |
| `test/frontend-core-helpers.test.js` | 6 | 5 |
| `test/frontend-desktop-open.test.js` | 6 | 3 |
| `test/frontend-orchestration-state-bridge.test.js` | 6 | 5 |
| `test/frontend-render-entry-state-bridge.test.js` | 6 | 4 |
| `test/frontend-tool-collapse-windowing.test.js` | 6 | 5 |
| `test/p2-debug-small.test.js` | 6 | 4 |
| `test/p2-project-assembly-window-consumers.test.js` | 6 | 6 |
| `test/p2-w1-6-feature-store-bridge.test.js` | 6 | 4 |
| `test/p2-w2-4-loader-batch.test.js` | 6 | 4 |
| `test/frontend-runtime-status.test.js` | 5 | 2 |
| `test/p2-w2-6-sidebar-session.test.js` | 5 | 3 |
| `test/thread-command-frontend.test.js` | 5 | 3 |
| `test/frontend-interrupt-voice-lifecycle.test.js` | 4 | 4 |
| `test/git-hover-browser-check.mjs` | 4 | 4 |
| `test/helpers/ph-project-restart-page.js` | 4 | 4 |
| `test/ph-project-browser-fixture.mjs` | 4 | 4 |
| `test/remote-panel-controls.test.js` | 4 | 4 |
| `test/frontend-chat-helpers.test.js` | 3 | 3 |
| `test/frontend-coder-threads-t006.test.js` | 3 | 3 |
| `test/frontend-sse-client.test.js` | 3 | 3 |
| `test/frontend-thread-list-aggregation.test.js` | 3 | 2 |
| `test/frontend-thread-store-t006.test.js` | 3 | 1 |
| `test/frontend-thread-succession-await-rebind.test.js` | 3 | 3 |
| `test/frontend-time-format.test.js` | 3 | 1 |
| `test/p2-debug-deep.test.js` | 3 | 3 |
| `test/p2-template-summary-imports.test.js` | 3 | 3 |
| `test/ph-project-selector-ui.test.js` | 3 | 2 |
| `test/frontend-boot-chain.test.js` | 2 | 1 |
| `test/frontend-claw-host-floats.test.js` | 2 | 2 |
| `test/frontend-claw-host.test.js` | 2 | 1 |
| `test/frontend-desktop-notify-navigation.test.js` | 2 | 2 |
| `test/frontend-im-thread-actions.test.js` | 2 | 2 |
| `test/frontend-panel-layout.test.js` | 2 | 2 |
| `test/frontend-ph-home-live-refresh.test.js` | 2 | 2 |
| `test/frontend-ph-project-guard.test.js` | 2 | 2 |
| `test/frontend-runtime-status-loader.test.js` | 2 | 2 |
| `test/frontend-scroll-reveal-observer.test.js` | 2 | 2 |
| `test/frontend-session-header.test.js` | 2 | 2 |
| `test/frontend-session-open-handoff-409.test.js` | 2 | 1 |
| `test/frontend-sidebar-runtime-stop.test.js` | 2 | 2 |
| `test/frontend-template-engine.test.js` | 2 | 2 |
| `test/frontend-thread-succession-404-refresh.test.js` | 2 | 2 |
| `test/frontend-workspace-entry-menu.test.js` | 2 | 2 |
| `test/i18n-module.test.js` | 2 | 2 |
| `test/p2-classic-hosts.js` | 2 | 1 |
| `test/p2-orphan-sidebar-bridges.test.js` | 2 | 1 |
| `test/p2-thread-case.js` | 2 | 2 |
| `test/p2-w1-3-batch3-esm-compat.test.js` | 2 | 1 |
| `test/p2-w1-7-session-merge.test.js` | 2 | 2 |
| `test/p2-w2-1-chat-row-windowing.test.js` | 2 | 1 |
| `test/p2-w2-11-chat-viewport-tail.test.js` | 2 | 2 |
| `test/remote-ui-surfaces.test.js` | 2 | 1 |
| `test/session-ui-context.test.js` | 2 | 2 |
| `test/check-frontend-globals.test.js` | 1 | 1 |
| `test/desktop-notify-finish-fact-frame.test.js` | 1 | 1 |
| `test/frontend-annotations-dormant.test.js` | 1 | 1 |
| `test/frontend-annotations-runtime-replacement.test.js` | 1 | 1 |
| `test/frontend-auth-client-bridge.test.js` | 1 | 1 |
| `test/frontend-chat-nav-follow.test.js` | 1 | 1 |
| `test/frontend-chat-scroll-restore.test.js` | 1 | 1 |
| `test/frontend-coder-plugin.test.js` | 1 | 1 |
| `test/frontend-conversation-visit.test.js` | 1 | 1 |
| `test/frontend-feature-ui-registry.test.js` | 1 | 1 |
| `test/frontend-foreground-sync-owner.test.js` | 1 | 1 |
| `test/frontend-fs-plugin-settings.test.js` | 1 | 1 |
| `test/frontend-generative-ui-panel.test.js` | 1 | 1 |
| `test/frontend-navigation-core.test.js` | 1 | 1 |
| `test/frontend-poll-session-consistency.test.js` | 1 | 1 |
| `test/frontend-process-toggle-top.test.js` | 1 | 1 |
| `test/frontend-provider-options.test.js` | 1 | 1 |
| `test/frontend-rail-panels-golden.test.js` | 1 | 1 |
| `test/frontend-render-rebuild-anchor.test.js` | 1 | 1 |
| `test/frontend-resource-identity.test.js` | 1 | 1 |
| `test/frontend-rollback-edit-buttons-race.test.js` | 1 | 1 |
| `test/frontend-session-index-push.test.js` | 1 | 1 |
| `test/frontend-session-menu-decls.test.js` | 1 | 1 |
| `test/frontend-session-readonly-view.test.js` | 1 | 1 |
| `test/frontend-sidebar-freshness.test.js` | 1 | 1 |
| `test/frontend-stream-draft.test.js` | 1 | 1 |
| `test/frontend-suspended-indicator.test.js` | 1 | 1 |
| `test/frontend-thread-await-surface.test.js` | 1 | 1 |
| `test/frontend-thread-ctx-menu.test.js` | 1 | 1 |
| `test/frontend-topic-reference.test.js` | 1 | 1 |
| `test/frontend-transport-domain.test.js` | 1 | 1 |
| `test/frontend-workspace-surface-panel-refresh.test.js` | 1 | 1 |
| `test/helpers/thread-engine.js` | 1 | 1 |
| `test/local-protocol-regression-matrix.test.js` | 1 | 1 |
| `test/model-settings-thinking-effort.test.js` | 1 | 1 |
| `test/p2-final-assembly-bridges.test.js` | 1 | 1 |
| `test/p2-input-action-tail.test.js` | 1 | 1 |
| `test/p2-input-model-tail.test.js` | 1 | 1 |
| `test/p2-thread-store-classic-timing-browser-check.mjs` | 1 | 1 |
| `test/p2-thread-store-domain.test.js` | 1 | 1 |
| `test/p2-w1-4-readonly-view.test.js` | 1 | 1 |
| `test/p2-w1-7-settings-bridge.test.js` | 1 | 1 |
| `test/p2-w2-10-batch10.test.js` | 1 | 1 |
| `test/plugin-settings-entry-single.test.js` | 1 | 1 |
| `test/remote-capability.test.js` | 1 | 1 |
| `test/remote-git.test.js` | 1 | 1 |
| `test/remote-workspace-create.test.js` | 1 | 1 |
| `test/runtime-mode-menu-browser-check.mjs` | 1 | 1 |
| `test/runtime-mode-menu.test.js` | 1 | 1 |
| `test/thinking-effort-roundtrip.test.js` | 1 | 1 |
| `test/time-format-browser-check.mjs` | 1 | 1 |

按右值的写法粗分（正则近似）：函数替身 355 处，数组 27 处，对象 59 处，其它（布尔、数字、字符串或变量）173 处。函数替身在模块改成直接引用后无法再经 `window` 顶替，是测试改造里最费事的部分。

- 替身最多的键：`ClawThreads(30)` `__clawAuthReady(24)` `currentRuntimeAgentId(24)` `getThreadForSession(21)` `focusedAgentId(18)` `getCurrentAgentRecord(18)` `currentMessages(17)` `getCurrentSessionViewIdentity(17)` `allAgents(16)` `RemoteConnections(15)` `refreshThreads(14)` `getActiveThreadInputTarget(14)` `ClawSidebarLayout(10)` `isRemoteNamespaceAgentId(9)` `currentInputRequests(9)` `handlePrebuiltAgentClick(9)` `renderAgentList(8)` `invoke(8)` `switchAgent(7)` `_lastRenderedChatSig(7)` `renderCurrentMainView(7)` `isRuntimeCalling(7)` `createCompactResumeHost(7)` `createRuntimeSwitchHost(7)` `createWorkspaceSurfaceHost(7)` `activeFeaturePanel(6)` `closeCtxMenu(6)` `runWorkspaceAction(6)` `currentLanguage(5)` `getThreadById(5)`
- 替身最多的测试文件：`test/p2-w1-4-session-dialogs.test.js(44)` `test/frontend-panel-lifecycle.test.js(37)` `test/frontend-input-convergence.test.js(24)` `test/frontend-ph-search-locate.test.js(22)` `test/input-wakeup-browser-check.mjs(19)` `test/frontend-trim-page.test.js(18)` `test/frontend-ctx-menu-items.test.js(15)` `test/sidebar-layout-browser-fixture.mjs(15)` `test/p2-w1-4-bridge.test.js(14)` `test/p2-w2-4-batch.test.js(13)` `test/frontend-sidebar-close-delete.test.js(12)` `test/ph-project-frontend-projection.test.js(12)` `test/p2-w2-7-menu-session.test.js(11)` `test/frontend-input-composer.test.js(9)` `test/frontend-rollback-runtime.test.js(9)`

## 9. 保留不动的键

- 只被 classic 脚本引用（19 个）：`_recentlyFinishedRuntimes` `enhanceMathInElement` `formatWorkspaceDate` `getAgentIconHtml` `getFeatureRepositoryData` `getWorkspaceSessions` `imWorkspaceAutoSaveTimer` `imWorkspaceRequest` `imWorkspaceState` `isEditableMarkdownBlock` `navigateToWorkspaceSession` `openImageZoom` `openUsageInfo` `phOpenProjectDirectory` `qqbotConfigRequest` `qqbotConfigState` `renderMarkdown` `replaceMarkdownBlock` `splitMarkdownBlocks`
- 只被注册它的文件自己经 `window.键` 调用（3 个）：`currentHookInspectorSignature` `currentOverviewSignature` `currentTodoPlanSignature`

## 10. 全部调用都不成环的键（37 个）

`__clawAuthReady` `_cleanupInputMetaBar` `_clearRecapForNewMessage` `_ensureInputMetaBar` `_maybeFetchRecap` `_renderQueueBubbles` `_renderRecapHint` `_sessionInputCache` `_switchEpoch` `_syncPersistentInputUi` `_syncQueueFromBackend` `_trackRecapSessionPresence` `_voicePendingSend` `_voiceRecording` `_voiceStopping` `activeFeaturePanel` `allAgents` `closeAuthSettings` `createGenUIViewState` `createWorkspaceSessionNavigationHost` `currentHookInspector` `currentHookInspectorSignature` `currentOverviewSignature` `currentRuntimeAgentId` `currentTodoPlanSignature` `featurePanelBody` `focusedAgentId` `getClawModelPresets` `getRuntimeWorkspaceSessionId` `openAuthSettings` `openReadOnlySession` `readOnlyMode` `renderGenUISpec` `resolveAgentPlugin` `setClawModelPresets` `syncPanelBodyHtmlCache` `updateQueueIndicator`
