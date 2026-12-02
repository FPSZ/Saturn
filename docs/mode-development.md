# Mode Development Guide

This guide explains how to design, configure, extend, and test custom **Modes** in Saturn using `ModeDefinition` TOML configuration, the host-controlled Sandbox Execution Layer, Agent Skills, and `@saturn-universe/plugin-sdk` v1 (`Apache-2.0`).

---

## 1. Mode Lifecycle

One Runtime Host owns the workspace, SQLite journal, and artifact store. It opens them once for all sessions. The startup Mode is the default for sessions without a selection.

1. The Host starts with built-in Modes, scans `$SATURN_HOME/modes/*/mode.toml` (default `~/.saturn/modes/*/mode.toml`), then applies `[modes."<ref>"]` overrides from `config.toml`. The scan sorts directories by name and uses the last definition when packages share a ref. Config overrides preserve fields they omit.
2. The Host and CLI use the same selector. A versioned reference selects that exact mode. A short name such as `ctf` selects the highest matching version. Two digit-only versions compare numerically. Other pairs compare using locale order. The legacy name `m4-c` selects `default@1`.
3. In an open session, use `/mode <name|name@version>` or send `session.mode.select` with `sessionId` and `modeRef`. The Host returns `SESSION_BUSY` while a Run is created, running, paused, or cancelling. Every accepted Run freezes its Mode and contributions for its lifetime. An explicit Mode on `run.submit` must match the session's selection or default.
4. The Host mounts each in-use Mode in an isolated Cordis scope. When the last session leaves a scope, the Host disposes its plugins, hooks, and tools before activating the next scope. Other sessions can continue using their scopes. The Host appends `session.mode.selected` after activation succeeds. Failed activation restores the previous scope and selection. `session.query` reports the persisted Mode after recovery. `host.status` reports the startup default.
5. When building a model request, Saturn represents calls from older Modes to tools absent from the current tool list as historical text. It includes the tool name, up to 512 UTF-8 bytes of arguments, and up to 1,024 UTF-8 bytes of result text. It removes those calls and results from the request's tool blocks and rebuilds the provider replay prefix without their private state. The journal retains the original messages. Active Turn calls and persisted replay prefixes keep their original semantics.

A `ModeDefinition` controls these layers:

- **`prompts`**: Base instructions, `core` / `execution_policy` overrides, and role-scoped sections (`main`, `planner`, `worker`).
- **`tools`**: Built-in tool toggles, allowlists/denylists, and default permission mode (`strict` | `default` | `full`).
- **`plugins`**: In-process Host extensions via `@saturn-universe/plugin-sdk` v1 (`saturn-registrar` or Cordis) with explicit tool grants.
- **`sandbox`**: Execution backend (`host` | `docker` | `gvisor` | `sysbox`), container lifecycle scope, image, mounts, network, resources, and fail-closed fallback policy.
- **`team`**: Default team preset, worker concurrency, delegation depth, and soft checkpoints.
- **`skills`**: Domain methodology via native Agent Skills auto-discovery, explicit `[skills."name@1"]` entries, or plugin-managed skill stores.

---

## 2. `ModeDefinition` & TOML Schema Reference

### Mode Bundle v1

A bundle can declare one or more Mode refs in a single `mode.toml`. Put the prompts, plugins, and Skills the bundle uses alongside that manifest.

```text
code-audit/
  mode.toml
  prompts/
    instructions.md
    core.md
    worker.md
  plugin/
    index.mjs
  skills/
    review/
      SKILL.md
```

```toml
[bundle]
schema_version = 1
name = "code-audit"
version = "1.0.0"
min_saturn_version = "0.1.2-dev.14"
license = "AGPL-3.0-only"
homepage = "https://example.com/code-audit"
description = "Static review and reporting"

[modes."code-audit@1".prompts]
instructions_file = "prompts/instructions.md"

[modes."code-audit@1".prompts.core]
mode = "append"
text_file = "prompts/core.md"

[[modes."code-audit@1".prompts.roles.worker]]
id = "review-worker"
text_file = "prompts/worker.md"
```

`[bundle]` and all its fields are optional. `schema_version` accepts `1`, `name` uses 1–64 lowercase ASCII letters, digits, dots, underscores, or hyphens and starts with a letter or digit. `version` and `min_saturn_version` use SemVer, including prereleases. Saturn reports a configuration error if it is older than the required version. `license`, `homepage`, and `description` are strings. Existing manifests with inline prompts and the legacy top-level `version = 1` remain supported.

`instructions_file` replaces `instructions`. `text_file` replaces `text` in `prompts.core`, `prompts.execution_policy`, and the `main`, `planner`, and `worker` prompt arrays. Choose one field in each section. Paths are relative to `mode.toml` and must point to regular `.md` files inside the bundle. Each file can contain up to 16 KiB of valid UTF-8 without NUL bytes. Use inline `instructions` and `text` for local `config.toml` overrides.

### Mode fields

Custom Modes are declared under `[modes."<name>@<version>"]` (validated by `modeDefinitionSchema` in `apps/runtime-host/src/context-extensions.ts`):

```toml
[modes."code-audit@1"]
display_name = "Code Audit Mode"
description = "Read-focused static audit with isolated Docker verification"

[modes."code-audit@1".prompts]
instructions = """
Focus on authentication, authorization, input validation, and secret handling.
Cite exact file paths and line ranges for every finding.
"""

# Optional: append to or replace core / execution_policy system sections
[modes."code-audit@1".prompts.core]
mode = "append"
text = "Prefer minimal reproducible verification scripts over broad edits."

# Optional: role-specific prompt sections (main | planner | worker)
[[modes."code-audit@1".prompts.roles.main]]
id = "audit-main-discipline"
priority = 30
required = true
mode = "append"
text = "Delegate independent modules to workers only when tasks do not overlap."

[[modes."code-audit@1".prompts.roles.worker]]
id = "audit-worker-discipline"
priority = 30
required = true
mode = "append"
text = "Report verified evidence and file/line references only."

[modes."code-audit@1".tools]
workspace_tools = true
process_manager = true
builtin_agent_tools = true
permission_mode = "default"       # "strict" | "default" | "full"
# allowed_tools = ["read_file", "list_dir", "glob", "grep", "todo_write"]
# denied_tools = ["write_file", "edit_file", "apply_patch"]

[modes."code-audit@1".tools.roles.main]
denied_tools = ["write_file", "shell", "audit_record_finding"]

[modes."code-audit@1".tools.roles.worker]
# allowed_tools = ["read_file", "audit_record_finding"]

[modes."code-audit@1".reasoning]
main_effort = "low"
worker_effort = "medium"

# Bind the Plugin inside this Mode. The Plugin is loaded only when this Mode is active.
[modes."code-audit@1".plugins.audit_helper]
enabled = true
entry = "./plugin/index.mjs"
allowed_tools = ["audit_record_finding", "audit_list_findings"]
read_only_tools = ["audit_list_findings"]
auto_approve_tools = ["audit_record_finding"]

[modes."code-audit@1".plugins.audit_helper.config]
strict_evidence = true

[modes."code-audit@1".sandbox]
backend = "docker"                # "host" | "docker" | "gvisor" | "sysbox"
scope = "per_run_and_worker"      # "none" | "per_run_and_worker"
image = "saturn-sandbox:latest"   # Local tag; set this to the image actually installed
network = "none"                  # "none" | "internal" | "proxy"
# network_name = "my-internal-net"
# proxy_url = "http://127.0.0.1:8888"
# cap_add = ["SYS_PTRACE"]
tmpfs_size_mb = 512
fallback_policy = "fail_closed"   # "fail_closed" | "allow_host_fallback"

[[modes."code-audit@1".sandbox.readonly_mounts]]
host_path = "/opt/shared-rules"
container_path = "/readonly/rules" # container_path MUST start with /readonly/

[modes."code-audit@1".sandbox.resources]
cpus = 2
memory_mb = 2048
pids_limit = 256
disk_soft_limit_mb = 2048

[modes."code-audit@1".sandbox.retention]
mode = "ttl"                      # "always" | "on_success" | "ttl"
ttl_hours = 24
```

### Role tool access and reasoning

The Mode-wide and role-specific allowlists are intersected. An omitted allowlist places no further restriction, while an empty allowlist permits zero tools. Either denylist can remove a tool. Plugin tools still require their existing Mode grants and invocation policies. At admission, Saturn pins each agent's available tools. A worker dispatched with `modeRef` uses the target Mode's worker filter.

Use `main_effort` and `worker_effort` to set the default reasoning effort per role. Supported values are `off`, `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`. An explicitly submitted effort takes precedence over the Mode role default, then Saturn uses the existing global Run and Profile defaults. `off` and `none` disable reasoning. Unsupported efforts follow the model's existing capability handling. A worker with a different `modeRef` uses the target Mode's worker default.

### Runtime tuning

```toml
[modes."code-audit@1".limits]
model_timeout_ms = 120000
stream_idle_timeout_ms = 30000
request_total_timeout_ms = 180000
shell_timeout_ms = 60000
max_parallel_tools = 4

[modes."code-audit@1".retry]
model_max_attempts_per_call = 3
tool_max_attempts_per_call = 1
base_delay_ms = 2000
max_delay_ms = 5000

[modes."code-audit@1".compaction]
enabled = true
threshold_ratio = 0.78
max_headroom_tokens = 16000
headroom_ratio = 0.12
min_recent_steps = 4
tail_window_ratio = 0.16
preflight_window_ratio = 0.80
max_halvings = 4
min_prefix_chars = 256
summary_timeout_ms = 30000
```

- The limits apply to individual model calls, stream idle time, total model request time, shell invocation time, and in-flight tool concurrency. Set positive integers within the Host hard limits. Each value resolves from the explicit Run setting, the Mode's `limits`, `[run_defaults]`, then the runtime default. Existing `model_idle_timeout_ms` and `model_total_timeout_ms` keys in `[run_defaults]` remain supported.
- Retry settings merge per field from the explicit Run setting, the Mode's `retry`, then the Host defaults. Set positive integers and keep `base_delay_ms` at or below `max_delay_ms`. Tool retries still follow the executor's existing rules for retryable operations.
- Compaction settings control automatic compaction, context pressure, recent-history protection, summary preflight sizing, and the summary call timeout. Ratios are between zero and one. `threshold_ratio` and `preflight_window_ratio` must be greater than zero. The summary timeout is a positive integer in milliseconds and uses the runtime's existing clamp against the model timeout. Explicit Run settings override Mode fields. Unspecified fields use the runtime defaults. Manual compaction remains available when automatic compaction is disabled.
- These values are frozen in the Run and agent configurations. A cross-Mode worker applies explicit Run tuning to the target Mode's settings.

### Team orchestration

```toml
[modes."code-audit@1".team]
max_depth = 1
default_concurrency = 2
max_concurrency = 4
max_active_depth1 = 4
worker_soft_checkpoint_ms = 900000
default_preset = "audit-review"

[[team_presets.audit-review.members]]
id = "review"
parent = "main"
task = "Review this request: {{prompt}}"
```

- `max_depth` limits the depth of prebuilt and dynamically dispatched teams. The main agent is at depth zero.
- Set `default_concurrency`, `max_concurrency`, and `max_active_depth1` to positive integers. The default concurrency must be at most the configured ceiling. A dispatch concurrency takes precedence over the Mode default. Saturn falls back to four and clamps the result to the Mode ceiling and any sandbox worker ceiling. Asynchronous coordinators use worker slots only for workers. The depth-one limit controls admission of dynamic workers independently of the concurrent execution limit.
- `worker_soft_checkpoint_ms` is the elapsed interval after which a worker gets a reminder to checkpoint its progress. Use `0` to disable the reminder. Existing top-level `worker_soft_checkpoint_ms` settings remain supported. The nested field takes precedence.
- A Run with an explicit `config.team` or `teamPreset` uses that selection. Otherwise, `default_preset` selects a named entry in `team_presets` and expands `{{prompt}}` with the submitted text. An unknown Mode default is reported when a submission needs it.

Each member of `spawn_team` may set `modeRef` to a short name such as `beta` or a versioned reference such as `beta@1`. The Host validates every explicit selector before accepting the dispatch. A member that omits `modeRef` inherits its parent's Mode. A worker using a different Mode gets that Mode's prompts, tools, plugins, and budgets within the parent Run's limits. Saturn retains the worker's Cordis scope while the worker is active and releases its reference when it finishes, fails, or is stopped, including on Run cancellation. Sessions and other workers using that scope keep their own references.

### Important Invariants

- **Do not duplicate top-level & nested prompt/tool keys**: `instructions`, `allowed_tools`, and `denied_tools` can be specified either directly under `[modes."..."]` or under `[modes."...".prompts]` / `[modes."...".tools]`, not both simultaneously.
- **Plugin tool subset rule**: `read_only_tools` and `auto_approve_tools` must both be subsets of `allowed_tools`.
- **Mode ownership**: A Plugin entry, configuration, and tool grant live in the Mode binding. The Plugin is loaded when a session uses that Mode.
- **Trusted config required for plugins**. Use a Mode package under `$SATURN_HOME/modes/`, the user `config.toml`, or an explicit `--config FILE`. Package entries resolve relative to `mode.toml`. A missing entry that starts with `./modes/` also resolves relative to `$SATURN_HOME` for compatibility. Workspace `.saturn/config.toml` cannot enable or reconfigure executable plugins.
- **Read-only mount prefix**: Every `sandbox.readonly_mounts[].container_path` must normalize under `/readonly/`.

---

## 3. `@saturn-universe/plugin-sdk` v1 API (`Apache-2.0`)

`packages/plugin-sdk/src/index.ts` defines the versioned plugin contract (`Apache-2.0` licensed, usable for proprietary or open-source plugins):

### Constants & Helpers

- `SATURN_PLUGIN_API_VERSION` = `1`
- `SATURN_PLUGIN_SDK_VERSION` = `'0.1.0'`
- `SUPPORTED_CORDIS_VERSION` = `'4.1.0'`
- `defineSaturnPlugin(declaration)` — creates a `kind: 'saturn-registrar'` descriptor
- `defineCordisPlugin(declaration)` — creates a `kind: 'cordis'` descriptor (must resolve the Host's `@deepseek-ai/cordis` `Context` instance)
- `validatePluginCompatibility(input)` — checks API, SDK, and Cordis compatibility

### Minimal registrar

A registrar exports its Plugin identity and a `setup(api)` function. Register the implementation with `api.registerTool(definition, { invoke })`. The definition identifies its source as `{ kind: 'plugin', sourceId: api.pluginId }`. The handler returns an `effect` and an `outcome`. Grant the tool by name in the active Mode’s Plugin table. For a complete, runnable read-only example, see [the notes Mode walkthrough](mode-quickstart.zh-CN.md).

```js
export default {
  id: 'audit_helper',
  version: '0.1.0',
  kind: 'saturn-registrar',
  apiVersion: 1,
  setup(api) {
    api.registerTool(
      {
        name: 'audit_ping',
        version: '1',
        source: { kind: 'plugin', sourceId: api.pluginId },
        description: 'Report whether the audit helper plugin is active.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        effects: 'read',
        supportsIdempotencyKey: true,
        supportsReconcile: false,
        concurrency: 'parallel',
        timeoutMs: 1000,
      },
      {
        async invoke() {
          return {
            effect: 'none',
            outcome: { status: 'success', content: [{ type: 'text', text: 'Audit helper ready.' }] },
          };
        },
      },
    );
  },
};
```

### `SaturnPluginRegistrarV1` Surface

| Member                                                 | Purpose                                                                                                  |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `pluginId`, `pluginVersion`, `workspaceRoot`, `logger` | Plugin identity, bound workspace root, and structured Pino logger                                        |
| `registerTool(definition, handler, options?)`          | Registers a tool; supports `scope` (`global`, `role`, `agentSession`) and returns an unregister disposer |
| `registerModelProfile(profile)`                        | Contributes a `ProviderProfile`                                                                          |
| `registerContextProvider(provider, options?)`          | Injects prompt or background sections during context assembly                                            |
| `registerHook(hook, options?)`                         | Registers `RuntimeHooks` (e.g., `evaluateToolPermission` for monotonic permission tightening)            |
| `onDispose(cleanup)`                                   | Registers async cleanup invoked when the plugin deactivates or the Host shuts down                       |

Valid `SaturnPluginScopeV1` shapes:

- `{ kind: 'global' }`
- `{ kind: 'role', roles: ['main' | 'worker' | 'planner' | 'search'] }`
- `{ kind: 'agentSession', agentSessionId }`

---

## 4. Reference Walkthrough: `ctf@1`

The built-in `ctf@1` Mode (`apps/runtime-host/src/modes.ts` + `plugins/saturn-plugin-ctf/`) demonstrates all extension mechanisms working together:

1. **Plugin Entry (`plugins/saturn-plugin-ctf/index.mjs`)**:
   - Validates `[modes."ctf@1"]` settings (`max_active_challenges`, `max_helpers_per_challenge`, `board_port`, `auto_submit`, `max_remote_instances`, etc.) in `settingsFor()`.
   - Manages per-session challenge boards, platform adapters (`ctfd`, `gzctf`, `ctfplus`), instance leases, and cleans up board/ledger handles via `api.onDispose()`.
2. **Per-Challenge Evidence-Checked Ledger (`src/ledger.mjs`)**:
   - Registers `ctf_record_fact`, `ctf_record_hypothesis`, and `ctf_query_ledger` scoped to each challenge (`challengeId` on `main` or bound `workSubpath` on workers).
   - Rejects `confidence = "verified"` facts without non-empty `evidence`, and rejects `verified` / `falsified` hypotheses without `outcome` and `evidence`.
   - Persists append-only JSONL under `<workspaceRoot>/.saturn/sessions/<sessionId>/plugins/ctf/ledgers/<challengeId>.jsonl`.
3. **Challenge Board & Live WebUI (`src/board.mjs`, `src/server.mjs`, `src/view.mjs`)**:
   - Registers `ctf_scan_workspace`, `ctf_board_init`, `ctf_board_register`, `ctf_board_update`, and `ctf_board_status`.
   - Serves a live loopback challenge board (`/board`) with SSE updates and per-challenge ledger inspection.
4. **Role-Scoped Policies (`apps/runtime-host/src/modes.ts`)**:
   - Defines global `prompts.instructions` and role-scoped sections for `main` (`<ctf_coordinator_policy>`) and `worker` (`<ctf_worker_policy>`).
5. **Mode & Sandbox Binding (`apps/runtime-host/src/modes.ts`)**:
   - Binds the `ctf` plugin with explicit `allowedTools`, `readOnlyTools`, and `autoApproveTools`.
   - Configures `docker` backend, `per_run_and_worker` scope, `saturn-sandbox:latest`, `network: 'none'`, `capAdd: ['SYS_PTRACE']`, resource limits, 24h TTL retention, `workerAllowTargetServices: true`, and `fallbackPolicy: 'fail_closed'`.

---

## 5. Skills Integration

Modes can combine three complementary Skill mechanisms:

1. **Native Agent Skills Auto-Discovery (`apps/cli/src/skill-cli.ts`, `packages/protocol/src/skills.ts`)**:
   - The Host discovers `<skill-name>/SKILL.md` in workspace `.saturn/skills/` and `.agents/skills/`, then user `$SATURN_HOME/skills/` and `~/.agents/skills/`. It then searches the active Mode package's `skills/` directory beside `mode.toml`, followed by explicit `[skills]` entries. The first matching name wins. Legacy user skill directories under `$SATURN_HOME/modes/` without a manifest keep their position with user skills.
   - Bundled skills appear in the active Mode's skill index and can be opened with `skill(action="load", skill="<name>")`.
   - Install or inspect skills via:
     ```bash
     saturn skill list
     saturn skill add github:owner/repo/path/to/skill --scope user
     saturn skill remove <name>
     ```
2. **Explicit Versioned Skills in `config.toml`**:
   ```toml
   [skills."qa@1"]
   path = "skills/qa/SKILL.md"
   resources = ["skills/qa/checklist.md"]
   ```
   Pass via `saturn --mode default --skill qa@1` or `/skill` in the TUI.
3. **Plugin-Managed Tools & Resources**:
   - A custom plugin can register domain-specific tools (for example, loading curated playbooks or checklists with strict `realpath` containment) and emit ledger/audit events when invoked.

---

## 6. Registering, Launching & Testing a Custom Mode

### Local Registration & Launch

1. Create a starter with `pnpm mode:create code-audit` from the Saturn repository, then edit the bundle under `modes/code-audit/`. Put each bundled Skill in `skills/<skill-name>/SKILL.md` with `name` and `description` frontmatter and a Markdown body.
2. Check and install the bundle, then verify it appears in the list.
   ```bash
   saturn mode check ./modes/code-audit
   saturn mode install ./modes/code-audit
   saturn mode list --json
   saturn mode check
   ```
3. Build any custom sandbox image if using `docker`/`gvisor`/`sysbox`, then launch:
   ```bash
   saturn --mode code-audit
   ```
4. Inspect resolved Host state and active Mode:
   ```bash
   saturn status --json
   ```

`saturn mode list` shows the built-in refs and each installed bundle's directory name, version, refs, and Skills. `saturn mode check [path]` checks manifests, prompts, plugin entry paths, and Skills offline. It reports warnings separately from validation errors. With no path it scans installed bundles.

`saturn mode install <source> [--ref <branch-or-tag>] [--name <dir-name>] [--force]` takes a local directory or a Git URL (`https://`, `http://`, `ssh://`, `git@host:path`, or `file://`). Git sources require Git and are shallow-cloned into a temporary directory. You can select a branch or tag with `--ref`; otherwise Git checks out the default branch. The bundle's `mode.toml` must be at the repository root.

For both sources, Saturn validates the bundle offline and prints its refs, plugin entries, and sandbox backends. The target name comes from `--name`, then `bundle.name`, then the local directory name or repository name with any `.git` suffix removed. Use `--force` to replace an existing bundle. The copy excludes `.git`, `node_modules`, `.saturn`, `.tmp`, and `.env` files. `saturn mode remove <name>` removes the bundle by its installed directory name. Both commands leave `$SATURN_HOME/config.toml` intact.

```sh
saturn mode install https://github.com/example/code-audit.git --ref v1.2.0
```

### Automated Testing

- **Plugin unit tests**: Test `setup(api, rawConfig)` with a lightweight mock `SaturnPluginRegistrarV1` object (see `tests/ctf-plugin.test.ts` for board, ledger, platform, and scope isolation assertions).
- **Host Mode integration tests**: Follow `tests/single-host-mode.test.ts` using `composeRuntime(store, root, undefined, { configFile, mode: 'code-audit@1' })` with `modelFixture` from `tests/fixtures/responses-fixtures.ts` to verify prompt injection, tool allowlists, sandbox configuration, live switching, rollback, and historical tool projection.

Run the existing Mode and Plugin test suites to verify your environment:

```bash
pnpm exec vitest run tests/single-host-mode.test.ts tests/external-plugins.test.ts packages/context/src/removed-tool-history.test.ts
```
