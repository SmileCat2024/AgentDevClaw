---
name: agent-studio-workflow
description: Use when developing a Feature, defining its tests, or running Test Runtime verification in an Agent Studio workspace.
---

# Agent Studio Workflow

## Start from conversation

The injected "当前目录与 Feature 状态" block shows the session working directory and its features each turn. When the directory already has features in development, continue with them; do not re-ask for the directory. When no goal is clear, confirm in conversation what capability to build and whether a target Agent is involved. The directory manifest (agent-studio.json) is created lazily by the first `studio_select_toolchain`, `studio_start_runtime`, or `studio_create_feature` call — there is no initialization step in conversation. Before using Node/npm for development, call `studio_detect_environment`, show the available bundled/system combinations to the user, and record their choice with `studio_select_toolchain`. If none fits, ask for the user's existing Node/npm paths or let them install a toolchain and detect again. If the chosen pair becomes unavailable, ask again rather than silently switching. For framework or host source work, inspect the current directory, installed packages and existing local repositories first; when additional source is actually needed, agree on a location with the user before using Git/Shell to clone it. Never assume a neighboring source checkout or require one for ordinary Feature development.

Before implementing a distributable Feature, follow [the Claw Feature package metadata contract](references/feature-package-metadata.md). The Claw repository owns that metadata contract; keep its tooling, templates and docs in Claw rather than changing the AgentDev framework. Fill `package.json.agentdev` from observed implementation before packaging; never rely on packager inference from the package name.

Features are first-class entities across directories: their status, verification evidence and snapshots live in a global registry. `studio_create_feature` / `studio_add_feature` automatically bind the feature to the current session, and conversations started from a feature card are pre-bound; never maintain this relation by hand.

## Choose the verification level first

Use the manuals as the first contract for ordinary Feature and standalone assembly work. If the manuals do not cover a needed behavior, a version differs, or Runtime evidence conflicts with them, inspect the relevant source and preserve the evidence; then treat the gap as documentation and regression-test work rather than a one-off discovery.

| Goal | Mode | What the result proves |
|---|---|---|
| Develop a Feature's tools, hooks, state and configuration | `feature-harness` | The isolated minimal Agent mounted the Feature and produced the asserted Runtime evidence |
| Validate a standalone Agent's declared package assembly | `agent-debug` | standalone metadata resolved to repository tgz packages plus matching Studio source overrides, then constructed and mounted |

`agent-debug` accepts only a registered `deployment.kind: "standalone"` Agent whose `metadata.features` is an object array with exact package versions. Built-in/prebuilt static Agents and `workspace` metadata are intentionally rejected at registration; keep validating their new Feature through `feature-harness`.

Neither mode validates HTTP routes, front-end panels, session IPC, or a prebuilt runtime host. Do not claim those layers passed based on a Studio Runtime run.

## Development loop

Standard order:

```text
studio_detect_environment   detect usable Node/npm combinations
studio_select_toolchain    save the user's choice; first call lazily creates the directory manifest
studio_create_feature       create, install, and register a standard npm Feature project
(write src/ implementation)
studio_define_test          save a test: input + session policy + executable assertions
studio_start_runtime        start the isolated Test Runtime
studio_run_test             build changed standard projects, hot-reload, and run assertions
studio_get_run              inspect a run record
(fix source from assertion failures and evidence, repeat studio_run_test)
studio_create_snapshot      explicitly create an immutable local tgz after current verification
studio_register_agent       register a real Agent project for agent-debug mode (when needed)
studio_save_checkpoint      persist the stateful session as a named checkpoint (optional)
studio_stop_runtime         stop; sessions persist and restore on next start
```

For a standalone assembly check, call `studio_register_agent`, then `studio_start_runtime { mode: \"agent-debug\" }`. Registration validates the same standalone metadata contract used by Runtime-plan preparation: relative `entry`, `deployment.kind: \"standalone\"`, object-form `features`, exact Feature versions, and an existing entry file. The Runtime replaces only matching Studio standard Feature projects with their built source entries and keeps remaining dependencies as repository tgz packages. Registration also syncs the Agent into the global registry that `claw run` consumes; on global-registration failure the result carries `globalRegistration` with the reason and fix — report it and retry after fixing, do not treat the Agent as consumable until it succeeds.

Only an implementation-only Feature edit is eligible for `studio_run_test` hot reload. If package name, `package.json.main`, export, `static inject`, Agent metadata, or Agent source changes, call `studio_stop_runtime` and start `agent-debug` again to rebuild the Runtime plan. Do not treat an assembly-shape change as a normal reload.

`studio_add_feature { projectDir }` registers an existing standard Feature project; re-registering the same package name at a new path moves it — status and verification ledgers survive when the source digest is unchanged. `studio_add_feature { name, modulePath }` remains for legacy ESM modules only; legacy modules can be tested but cannot create a Snapshot. Auxiliary: `studio_get_directory`, `studio_remove_feature`, `studio_list_tests`.

### Feature project requirements

Default development form is a standard npm Feature project created by `studio_create_feature`:

- Source lives in `src/`; the Runtime loads the built `dist/index.js` entry.
- Never edit files under `dist/`, `node_modules/`, or any other build output. Hand-patching build output never affects an already-running Runtime (module cache) and is silently wiped by the next build; always fix `src/` and let `npm run build` produce the output.
- `studio_run_test` synchronously runs `npm run build` before comparing the built entry digest and hot-reloading. Do not run `npm pack` for ordinary edit/test iterations.
- The class instance's `name` is the kebab-case Feature name generated by the scaffold.
- `studio_create_feature` requires Claw Manifest v3 metadata and writes it to `package.json.agentdev`. Follow [the package metadata contract](references/feature-package-metadata.md); this is Claw-owned metadata, and its producer / docs remain in the Claw repository. The three optional faces (`featureExport` / `uiPanels` / `serverFace`) declare the plugin package's UI and server assets — declare them only when the corresponding `client/` or `server/` build output exists.
- Runtime dependencies: only host-provided `@agentdevjs/*` packages may be declared without bundling (in `dependencies` / `peerDependencies`). Third-party runtime libraries must be shipped inside the tgz — bundle them into `dist/` at build time (e.g. tsup `noExternal`; `tsup` externalizes anything listed in `dependencies`, and an import placed only in `devDependencies` may be bundled unexpectedly). The Runtime environment only unpacks the tgz and links host `@agentdevjs/*`; it never runs a package manager, so an unbundled third-party dependency is rejected at snapshot and install. Tooling belongs in `devDependencies`.
- Registration order is free: the Runtime assembles in `static inject` dependency order automatically. Cycles or missing dependencies fail at start/sync with the full dependency graph in the error.

Legacy `.js` / `.mjs` modules remain supported through `studio_add_feature { name, modulePath }`, but they are a compatibility path, not the default project form.

### Module templates

Tool-only feature (most common — no `static hooks` / `static inject` needed):

```js
// features/my-feature/index.mjs
const myTool = {
  name: 'my_tool',
  description: 'What it does and when the model should call it.',
  parameters: {
    type: 'object',
    properties: {
      question: { type: 'string', description: '...' },
    },
    additionalProperties: false,
  },
  execute: async (args) => ({ ok: true, answer: args.question }), // string or object
};

export class MyFeature {
  name = 'my-feature';            // must equal the studio_add_feature name
  description = '...';
  getTools() { return [myTool]; } // tools are exposed via getTools()
}
```

Feature with lifecycle hooks:

```js
export class MyFeature {
  name = 'my-feature';

  // static hooks is an OBJECT MAP: key = method name, entry = { lifecycle, kind, role? }.
  // It is NOT an array, and entries have no `method` field.
  static hooks = {
    onCallStart: { lifecycle: 'CallStart', kind: 'observe' },
    beforeTool: { lifecycle: 'ToolUse', kind: 'guard', role: 'advisor' },
  };

  static inject = ['other-feature']; // string array of feature names this depends on; omit when standalone

  onCallStart(ctx) { /* observe: side effects only, no return value */ }
  beforeTool(ctx) {
    // guard: return 'continue' | 'approve' | 'deny' | { action: 'deny', reason: '...' }
    // These literals ARE the runtime decision values (lowercase strings); never
    // `import 'agentdev'` inside a project module — the project directory has no
    // resolvable node_modules, and the import failure breaks mount. See
    // agentdev-feature-guide → reverse-hooks-reference → "JS 与 TS 双态速查".
    return 'continue';
  }
  getTools() { return []; }
}
```

### Declaration schema quick reference

- `lifecycle` — one of: `AgentInitiate`, `AgentDestroy`, `CallStart`, `CallFinish`, `StepStart`, `StepFinish`, `ToolUse`, `ToolFinished`, `ToolResultTransform`.
- `kind` — `observe` (any lifecycle, side effects only) | `guard` (only `ToolUse` / `StepFinish`, returns a decision) | `transform` (only `ToolResultTransform`, rewrites the tool result).
- `role` — `policy` | `advisor`; valid on `guard` only, defaults to `advisor`; at most one `policy` per lifecycle across the assembly.
- `static hooks = {}` or omitting it entirely means "no lifecycle hooks" — correct for tool-only features.
- `static inject` is a string array (`['dep-name']`); a non-array value is ignored as if undeclared.

## Test definition

`studio_define_test` stores a stable `id`, `title`, the `input` sent to the Runtime, a `sessionPolicy`, and an `assertions` list. `passed` is machine-judged from run evidence; a run without assertions records evidence but never advances a Feature to `verified`.

### Session policy

- `fresh` (default) — empty context and empty Feature state. Use for deterministic single-scenario verification.
- `stateful` — continues the `default` session (conversation history and Feature state). Use for multi-step flows.
- `checkpointed` — restores from a named checkpoint and does not write back. Run stateful to reach a state, `studio_save_checkpoint { name }` to snapshot it, then regression tests always start from the same state.

### Executable assertions

Five kinds:

| kind | required | judges |
|---|---|---|
| `tool-executed` | `tool` | the tool actually executed (not denied) at least `count` times (default 1) |
| `tool-denied` | `tool` | the call was denied by a guard; `reasonIncludes` checks a substring of the denial reason |
| `tool-result-path` | `tool`, `path`, `equals` | the tool's delivered result (post-transform, as the model received it) at the JSON path (e.g. `$.openCount`) deep-equals the expected value; `occurrence` picks the Nth call (default last) |
| `reply-includes` | `text` | the final model reply contains the text |
| `hook-observed` | `lifecycle` | the hook actually fired; `feature` / `method` / `subject` (associated tool) narrow the match |

Notes:

- `tool-result-path` sees the transform-delivered result — assert masked values there, not raw ones.
- For guard-rejection tests use `tool-denied`; do not put the rejected tool in a `tool-executed` assertion.
- `description` fields (test and assertion level) carry intent for humans; they never affect the verdict.

## Test Runtime

`studio_start_runtime` spawns an independent process. `feature-harness` mounts every project Feature in `static inject` dependency order on a minimal Agent whose system message is built from the project name, goal, and target Agent. `agent-debug` loads the Agent registered through `studio_register_agent`, resolves its metadata dependencies, and mounts the frozen mixed source/repository plan. Init failures fail the start; no mode silently falls back to the other. The model resolves from the `modelPreset` argument, then the target Agent configuration when applicable, then the agent-studio configuration and global default.

- The Runtime runs in the project directory environment; file, shell, and network effects are real.
- Sessions and checkpoints live under the project's `.agent-studio/` directory; the stateful session survives stop/start.
- Each `studio_run_test` first syncs source: new Features are mounted, changed modules hot-reload. A reload or init failure rolls back to the last working revision automatically; the Runtime stays testable.
- The Runtime appears in the left-side agent list as `studio-sandbox:<directory>`; users can view its session but cannot type into it — test input comes only from `studio_run_test`. Its logs join the debug stream tagged `studio-run:<runId>`, so debugging tools can filter records for a single test run.

## Reading run results

The `studio_run_test` return value is the full result; use `studio_get_run` to revisit (with `runId` for the full record, without for a recent list).

- `passed: true` — every assertion passed. `passed: false` — check `assertionResults`: each entry carries `ok` and a concrete `detail` (expected vs actual value, path, counts).
- `phase: "reload"` with `ok: false` — hot-reload failed and the test never ran; check `stage` and `error` in `reloadSummary`. The Runtime already rolled back; fix the source and retry.
- `toolCalls` — per-tool evidence in call order: `feature` attribution, `denied` flag (with the guard reason when denied), and `result` — the final delivered result the model received.
- `hooks` — every hook that actually fired: feature / method / lifecycle / kind / subject / decision / durationMs.
- `featureCoverage` — evidence grouped by owning Feature: executed tools, denied tools, and hook signatures.
- `featureRevisions` — the source fingerprint each Feature was actually running in this run; use it to confirm which revision a result belongs to.
- `session` — the policy used, where it restored from, and where it saved.
- For a quick check without a saved test, pass `input` + `assertions` directly.

## Framework references

Three companion skills ship with this feature. Invoke them before and during implementation — do not guess framework contracts from memory:

- `agentdev-feature-guide` — the complete Feature development reference: capability boundaries, tool contracts, lifecycle methods, hook design, state capture/restore, configuration manifests, and troubleshooting. Read it before designing any Feature beyond a simple tool; its `references/` directory has per-topic deep dives (runtime, tools, quality, examples).
- `agentdev-agent-assembly` — how to assemble an agent from features (BasicAgent, feature ordering, target agent configuration).
- `agentdev-feature-packaging` — packaging and delivering a verified Feature as a distributable artifact.

For the module declaration schema (`static hooks`, `static inject`, lifecycle values), the quick reference above covers daily use; `agentdev-feature-guide` is the authority.

## Status terms

- `implemented` — source exists (initial state after `studio_add_feature`).
- `mounted` — the Test Runtime has loaded the Feature's current source. A hot reload returns the Feature here: the previous `verified` no longer holds.
- `verified` — some passed run's evidence (executed tools / denials / fired hooks) is attributed to this Feature. Each Feature keeps its own ledger; `verification` records the source runId, time, and coverage detail. A library Feature with no tools and no hooks can never earn direct evidence; when a passed run verifies a Feature that depends on it via `static inject`, it advances together (`verification.transitiveVia` lists the covering dependents), so a pure-logic Feature never needs a fake hook just to be observed.
- `snapshotted` — a verified standard Feature project was packed to an immutable tgz in the local user Feature repository.
- `published` — a shared repository or external system has changed.

`verified` never packages automatically. `studio_create_snapshot` requires the current built digest to match the verification ledger; if source changed, rerun the test first. The same package version may be snapshotted again only when the archive bytes match; otherwise bump `package.json` version, verify again, then snapshot. Only Runtime-produced results support implemented/mounted/verified; never claim them from source edits alone. Confirm with the user before publishing or calling APIs with real external effects. Feature reload rollback restores code and state inside the Runtime only; external side effects that already happened are not undone.
