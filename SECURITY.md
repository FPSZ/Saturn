# Security Policy

## Architecture & Trust Boundaries

Saturn separates **Host control** from **untrusted workspace inputs** and **sandboxed execution**:

| Surface | Privilege / Trust Level | Safeguards |
| --- | --- | --- |
| **Runtime Host (`apps/runtime-host`)** | Trusted local process (native OS access, SQLite EventLog, `~/.saturn/credentials.*`) | Single-owner Host lock; credentials stored outside workspace (`~/.saturn/`) and never committed or echoed to diagnostics |
| **External Plugins (`[modes."<ref>".plugins.*]`)** | **Full Host privilege** (in-process Node ESM) | **Trusted config only**: enabled plugins in workspace `.saturn/config.toml` fail before import with `PLUGIN_TRUST_REQUIRED`; only user `~/.saturn/config.toml` or explicit `--config` may load external plugins |
| **Project MCP Servers (`.mcp.json`)** | Untrusted by default | Workspace `.mcp.json` servers are blocked until explicitly trusted by the operator via `saturn mcp trust`; write tools require approval under `strict`/`default` permission modes |
| **Sandbox Execution Layer (`docker` / `gvisor` / `sysbox`)** | Isolated container per Run / Worker (`per_run_and_worker`) | Workspace snapshots exclude `.saturn/` and `.env*`; read-only mounts restricted to `/readonly/...`; CPU, memory, PID, tmpfs, disk soft limits, and network modes (`none` / `internal` / `proxy`) enforced by Host |

### Fail-Closed Defaults & Permission Monotonicity

- **Fail-Closed Sandboxes**: Modes configured with a container backend (`ctf@1` with `docker`, or custom Modes configured with `docker` / `gvisor` / `sysbox`) default to `fallback_policy = "fail_closed"`. If the container runtime is unavailable, Saturn refuses execution rather than silently running commands on the Host. Host fallback requires explicit operator opt-in (`--allow-unsafe-sandbox-fallback` or `fallback_policy = "allow_host_fallback"`).
- **Protected Paths & Monotonic Hooks**: Even in `/permission full` mode, access to `.saturn/`, `.env*`, and non-`git` `.git` paths remains hard-denied. Plugin hooks (`RuntimeHooks.evaluateToolPermission`) can only monotonically tighten—never relax—tool permissions.
- **Skill Path Containment**: Built-in and plugin-managed skill loaders validate paths with `realpath` containment to prevent directory traversal (`..`), absolute path escapes, and symlink escapes.

## Supported Versions

Only the latest `main` branch and latest tagged release receive security updates.

## Reporting a Vulnerability

**Please do NOT report security vulnerabilities in public GitHub Issues, Discussions, or Pull Requests.**

If you discover a security vulnerability in Saturn (including sandbox escapes, plugin/MCP trust bypasses, path traversal, or credential leakage):

1. Report privately via **GitHub Security Advisories**:
   <https://github.com/Saturn-Universe/Saturn/security/advisories/new>
2. Or email the maintainer directly at `mmmick0960@gmail.com`.

Please include:

- Affected version / commit SHA and active Mode (`default@1`, `ctf@1`, or custom Mode)
- Minimal reproduction steps or proof-of-concept
- Expected vs. actual security boundary behavior and impact assessment

We aim to acknowledge reports within 72 hours and coordinate a fix and advisory before public disclosure.
