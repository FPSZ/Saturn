<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/saturn-logo-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/saturn-logo-light.png">
  <img alt="Saturn" src="docs/assets/saturn-logo-light.png" width="220">
</picture>

<p><a href="README.md">中文</a> · <strong>English</strong></p>

<p><strong>Everything is a Mode — One local runtime for every security agent framework.</strong></p>

<p>
  Penetration testing, security auditing, CTF, and CVE reproduction — switch scenarios with a single <code>--mode</code> flag instead of rewriting a new agent framework every time.<br>
  Built-in multi-agent orchestration powered by the <a href="https://github.com/cordiverse/cordis">Cordis</a> plugin system lets you compose prompts, toolsets, sandboxes, and live boards into pluggable Modes.
</p>

<p>
  <img src="https://img.shields.io/badge/license-AGPL--3.0%20%C2%B7%20SDK%20Apache--2.0-0284c7" alt="License">
  <img src="https://img.shields.io/badge/node-%3E%3D26-d97706" alt="Node 26+">
  <img src="https://img.shields.io/badge/sandboxes-Docker%20%C2%B7%20gVisor%20%C2%B7%20Sysbox-0891b2" alt="Sandboxes">
  <img src="https://img.shields.io/badge/state-SQLite%20EventLog-1e293b" alt="SQLite EventLog">
</p>

<p>
  <a href="#3-minute-quickstart">Quickstart</a> ·
  <a href="#built-in-security-mode">Built-in Mode</a> ·
  <a href="#runtime-architecture">Architecture</a> ·
  <a href="#configuration">Configuration</a> ·
  <a href="docs/mode-development.md">Build a Mode</a> ·
  <a href="#security-isolation--trust-boundaries">Security Isolation</a> ·
  <a href="#faq">FAQ</a> ·
  <a href="#documentation">Documentation</a>
</p>

</div>

```bash
saturn --mode ctf   # Concurrent container solvers · platform sync · live challenge board (/board)
```

<!-- TUI Demo Preview: save terminal recording to docs/assets/tui-demo.gif and uncomment below -->
<!-- ![Saturn Braille 3D TUI Demo](docs/assets/tui-demo.gif) -->

## Why Saturn

- **Everything is a Mode, composable on [Cordis](https://github.com/cordiverse/cordis)**: Package prompts, toolsets, container images, permission policies, and web boards into self-contained Modes. Security audits, CTF, and CVE reproduction share one local runtime core with zero cross-mode residue.
- **Real container isolation, `fail_closed` by default**: Supports Docker / gVisor / Sysbox with `per_run_and_worker` isolation (every concurrent task gets its own container, excluding `.saturn/` and `.env*`). If the container runtime is unavailable, Saturn refuses execution instead of silently falling back to the host.
- **Multi-agent orchestration with crash-safe `/resume`**: A coordinator decomposes and dispatches subtasks across isolated containers while persisting every event to local SQLite. Resume interrupted sessions with `/resume`, redirect live runs with `/steer`, or ask side questions with `/btw`.
- **Evidence chains and live boards for security workflows**: Built-in fact and hypothesis ledgers track targets, verified findings, and execution evidence; CTF mode ships with a live web challenge board (`/board`) and concurrent solvers for traceable results.

## Built-in Security Mode

| Mode | Use Case | Default Sandbox Backend | Core Capabilities |
| --- | --- | --- | --- |
| `ctf@1` | Automated CTF solving | `docker` (`per_run_and_worker`) | Concurrent container solvers, CTFd / GZCTF / CTFPlus platform sync & target instance leases, and live web challenge board (`/board`) |

> Package penetration testing, code auditing, CVE reproduction, or other vertical security workflows as custom Modes with `pnpm mode:create`. [Mode Quickstart (zh-CN)](docs/mode-quickstart.zh-CN.md) · [Mode Development Guide](docs/mode-development.md)

## Runtime Architecture

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/saturn-architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/saturn-architecture-light.svg">
  <img alt="Saturn Runtime Architecture" src="docs/assets/saturn-architecture-light.svg" width="100%">
</picture>

## 3-Minute Quickstart

Prerequisites: **Node.js `>= 26`**, **Docker** (source builds require **pnpm `12.18.0`**; **Sysbox** is optional if you configure custom Modes with a Sysbox sandbox).

### 1. Install CLI (npm or source build)

```bash
# Option A: install globally via npm (recommended)
npm install -g @saturn-universe/cli

# Option B: cross-platform installer (CLI + saturn-sandbox:latest image)
curl -fsSL https://raw.githubusercontent.com/Saturn-Universe/Saturn/main/install.sh | bash
# Windows PowerShell:
# irm https://raw.githubusercontent.com/Saturn-Universe/Saturn/main/install.ps1 | iex

# Option C: build from source and link CLI
git clone https://github.com/Saturn-Universe/Saturn.git && cd Saturn
pnpm install --frozen-lockfile && pnpm build && pnpm link:cli
```

### 2. Configure Provider & Credentials

```bash
saturn provider add     # Interactively connect a provider, save keys under ~/.saturn/, and pick a model
saturn config check     # Validate ~/.saturn/config.toml and the active profile
```

### 3. Prepare the Sandbox Image & Launch a Security Mode

```bash
# Build the unified saturn-sandbox:latest image from source (or pull via install.sh / install.ps1)
./docker/sandboxes/build.sh
saturn --mode ctf
```

## Configuration

After running `saturn provider add` or `saturn config init`, your user configuration lives at `~/.saturn/config.toml`:

```toml
version = 1
default_profile = "example/example-model"

[providers.example]
base_url = "https://api.example.com/v1"
protocol = "openai-responses"
credential_ref = "env:SATURN_PROVIDER_API_KEY"
models = ["example-model"]

[run_defaults]
mode_ref = "ctf@1"
permission_mode = "default"

[modes."custom@1".plugins.my_plugin]
enabled = true
entry = "./plugins/my-plugin/index.mjs"
allowed_tools = ["my_tool"]

[modes."custom@1".sandbox]
backend = "docker"
image = "saturn-sandbox:latest"
network = "none"
fallback_policy = "fail_closed"
```

<details>
<summary>Full Configuration Reference (model overrides, MCP, Web Search, readonly mounts, heavy sandbox)</summary>

See the full template in [`config.example.toml`](config.example.toml), which covers:
- `[providers.<id>.model_overrides."<model>"]`: custom context window, output token cap, and reasoning effort levels;
- `[mcp_servers.<name>]`: global stdio / Streamable HTTP MCP servers with explicit read-only tool allowlists;
- `[web_search]`: Host-side online search and page fetch (container sandboxes keep their own isolated network policy);
- `[modes."<ref>".sandbox]`: `per_run_and_worker` lifecycle, `/readonly/...` mounts, CPU/memory/PID quotas, and `ttl` retention.

</details>

## Security Isolation & Trust Boundaries

| Mechanism | Default Behavior & Guarantees |
| --- | --- |
| **Multi-Backend Containers** | Supports `docker` / `gvisor` / `sysbox` with `per_run_and_worker` scope so every concurrent worker gets an isolated container |
| **Fail-Closed Policy** | Refuses execution when the container runtime is unavailable rather than falling back to Host (requires explicit `--allow-unsafe-sandbox-fallback`) |
| **Workspace & Key Isolation** | Workspace snapshots exclude `.saturn/`, `.env*`, and non-`git` `.git` paths; API credentials stay on Host and are never mounted into containers |
| **Quotas & MCP Trust Gating** | Enforces CPU / memory / PIDs / soft disk quotas and network policies (`none` / `internal` / `proxy`); project `.mcp.json` servers require `saturn mcp trust` |

## Common Interactive & Management Commands

- **Session & Mode Control**: `/mode` to inspect or switch Mode, `/resume` to continue from SQLite state, `/permission [strict|default|full]` to adjust approval policy.
- **Live Intervention & Board**: `/steer` to guide an active run, `/btw` for side questions without polluting history, `/board` to open the live web board, `/usage` to inspect token usage.

```bash
# Skills · MCP · Sandbox Lifecycle
saturn skill add github:owner/repo/path/to/skill --scope user
saturn mcp trust
saturn sandbox list && saturn sandbox clean --older-than 24
```

## FAQ

1. **What is the difference between a Mode, Plugin, Skill, and MCP?**
   In short: a **Skill** is an instruction playbook, an **MCP** server exposes external tools, a **Plugin** is Cordis extension code running inside the Host, and a **Mode** packages prompts, plugins, sandbox policies, and boards into one complete security workflow. Pick a `--mode` for daily use, add Skills/MCP for quick capabilities, or build a Mode to package a full vertical workflow.
2. **Why does it refuse to run without Docker?**
   Security Modes (such as `ctf`) default to `fail_closed` container isolation so untrusted binaries and exploits never silently execute on your host. Start Docker and pull `saturn-sandbox:latest` (or run `./docker/sandboxes/build.sh`). For trusted local debugging only, pass `--allow-unsafe-sandbox-fallback`.
3. **How do I plug in my own security scripts, MCP servers, or build a custom Mode?**
   For lightweight extensions, drop skills into `~/.saturn/skills/` or attach MCP servers via `saturn mcp add`. To package a full security workflow (prompts, Cordis plugin tools, sandbox policy, and board) as a reusable Mode, run `pnpm mode:create <name>` and configure `[modes."<name>@1"]` in `~/.saturn/config.toml` — see the [Mode Development Guide](docs/mode-development.md).

## Responsible Use

Saturn is built strictly for **authorized penetration testing, security auditing, CTF competitions, CVE research, and defensive hardening**. Unauthorized scanning, exploitation, or data access against systems you do not own or have explicit permission to test is strictly prohibited. Operators are solely responsible for obtaining proper authorization and complying with all applicable laws.

## Documentation

For Mode SDK APIs, full configuration templates, and built-in security Mode details, see:

- **[Mode Quickstart (zh-CN)](docs/mode-quickstart.zh-CN.md)** — scaffold and verify your first read-only Mode with `pnpm mode:create`.
- **[Mode Development Guide](docs/mode-development.md)** — `ModeDefinition` schema, `@saturn-universe/plugin-sdk` v1, Cordis plugin registration, and custom Mode testing.
- **[Configuration Template](config.example.toml)** — complete starter config for providers, defaults, MCP, Web Search, plugins, and custom Modes.
- **Built-in Security Mode**: [CTF Mode](plugins/saturn-plugin-ctf/README.md) (concurrent container solvers, platform sync, per-challenge ledgers, and live board).

To report a security vulnerability, see [SECURITY.md](SECURITY.md). To contribute code and verify workspace boundaries, see [CONTRIBUTING.md](CONTRIBUTING.md).

## License & Commercial Use

- **Core Runtime & Built-in Plugins**: Licensed under **`AGPL-3.0-only`** (see [`LICENSE`](LICENSE)); hosted/network deployments of modified versions must comply with AGPL-3.0 source disclosure obligations.
- **Plugin SDK (`@saturn-universe/plugin-sdk`)**: Licensed under **`Apache-2.0`** (see [`packages/plugin-sdk/LICENSE`](packages/plugin-sdk/LICENSE)), allowing independent plugins and custom Modes to be written and distributed permissively.
- **Attribution & Commercial Licensing**: Redistributions must preserve copyright notices and [`NOTICE`](NOTICE); closed-source embedding, OEM redistribution, or commercial SaaS exemptions require a commercial license (see [`COMMERCIAL_LICENSE.md`](COMMERCIAL_LICENSE.md)).
