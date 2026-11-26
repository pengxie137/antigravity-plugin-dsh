---
name: dsh-delegate
description: Use when working with a local DeepSeek Harness (DSH) installation — reading/writing Omni Memory and knowledge documents, loading DSH rules and skills, searching session logs, directly calling DSH Cordis plugins or MCP tools, or delegating tasks to the DSH agent via dsh_dsh-bridge.
---

# Working with DeepSeek Harness (DSH) in Antigravity

The `dsh_dsh-bridge` MCP server connects Antigravity to a local DeepSeek Harness installation (supporting both DSH Green-Portable layouts and standard `~/.dsh` installations).

> **Lazy MCP Calling Note**: If `dsh_*` tools appear under `Lazy:` in `<mcp_servers>`, inspect `<appDataDir>/mcp/dsh_dsh-bridge/<toolName>.json` once if needed and invoke via `call_mcp_tool` (`ServerName: "dsh_dsh-bridge"`).

## 1. Pick the Fastest Layer

| Goal | Tool | Typical Latency |
| --- | --- | --- |
| Check DSH paths, version, Web UI status, workspaces, or set custom `base_dir` / `dsh_home` | `dsh_status` | ~15 ms |
| Read/write layered memories, search knowledge documents, read context archives, or load persona | `dsh_memory` | ~10 ms (direct `node:sqlite`) |
| Read DSH `prompt-inject.md`, `user-rules.md`, workspaces, or any DSH `SKILL.md` | `dsh_context` | ~10 ms (direct FS) |
| Browse/search past DSH sessions or read full session transcripts | `dsh_list_sessions`, `dsh_read_session` | ~50 ms (`.jsonl.zstd`) |
| Execute a specific DSH Cordis plugin tool or DSH-mounted MCP tool directly | `dsh_list_tools` → `dsh_call_tool` | ~3 s first boot, then ~20 ms |
| Delegate a complete multi-step task or resume a DSH session | `dsh_run` | Full LLM turn(s) |

## 2. DSH Memory & Context (`dsh_memory` & `dsh_context`)

- **Sync project context**: Call `dsh_memory` with `{"action": "snapshot", "cwd": "<project_dir>"}` to retrieve the layered memory snapshot (`soul`, `user`, `rule`, `project`, `fact`) and persona for that workspace.
- **Search memories, documents & archives**: Call `dsh_memory` with `{"action": "search", "query": "<keywords>", "scope": "all", "cwd": "<project_dir>"}`, then `{"action": "doc_read", "id": "<doc_id>"}` to read full documents.
- **Write back shared findings**: Call `dsh_memory` with `{"action": "write", "layer": "lesson"|"fact"|"project"|"rule"|"user", "title": "...", "content": "..."}` so both Antigravity and DSH share one persistent memory store.
- **Load DSH skills**: Call `dsh_context` with `{"action": "overview", "cwd": "<project_dir>"}` to list available DSH skills, then `{"action": "skill", "name": "<skill_name>", "cwd": "<project_dir>"}` to read its `SKILL.md` and companion file paths.

## 3. Calling DSH Plugins & MCP Tools Directly (`dsh_list_tools` / `dsh_call_tool`)

`dsh-bridge` lazily boots a persistent `agy-host` Cordis worker mirroring `profiles/web` (with an ephemeral loopback `webServer` on port `0` to avoid port conflicts, and GUI-saved `.credentials.yaml` enabled). Stateful plugin workers stay alive across calls.

1. Inspect schema first: `dsh_list_tools` with `{"filter": "<keyword>", "include_schema": true}`.
2. Execute tool: `dsh_call_tool` with `{"tool": "<tool_name>", "args": {...}, "cwd": "<project_dir>"}`.
3. Query internal plugin HTTP endpoints (`/__dsh/*`): `dsh_call_tool` with `{"http_path": "/__dsh/omni/status"}`.
4. `mcp-chrome-devtools` is disabled by default in `agy-host` to prevent unexpected browser window popups; pass `"enable_chrome_mcp": true` only when explicitly needed.
5. Pass `"restart": true` to `dsh_list_tools` after editing local DSH plugin code.

## 4. Delegating to the DSH Agent (`dsh_run`)

1. `dsh_run` mirrors `profiles/web` into `profiles/agy` and invokes `dsh --profile agy --json` via stdin.
2. Always pass an explicit `cwd`. Resuming via `session_id` requires the **exact same `cwd`** recorded when the session was created.
3. Optionally override the model route for a single run via `provider` and `model`.
4. For unattended file modifications, pass `permission_mode` (`"workspace-write"` or `"danger-full-access"`) and `approval_policy: "never"`.
5. Verify both `status: completed` and `reason.kind === "completed"`.
